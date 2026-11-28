//! Discord's local RPC. Each activity owns its IPC connection.

use std::{
   collections::BTreeMap,
   io::{self, Read, Write},
   sync::{
      Arc, Mutex, PoisonError,
      atomic::{AtomicBool, Ordering},
   },
   time::{Duration, Instant},
};

use phoenix_runtime::js::background::{Settlement, in_background};
use rquickjs::{Ctx, Exception, Function, Object};
use serde::{Deserialize, Serialize};
use serde_json::json;

#[cfg(unix)]
type Pipe = std::os::unix::net::UnixStream;
#[cfg(windows)]
type Pipe = std::fs::File;

const TIMEOUT: Duration = Duration::from_secs(2);
const FRAME_LIMIT: usize = 64 * 1024;

#[derive(Default)]
pub struct Presence {
   closed: AtomicBool,
   clients: Mutex<BTreeMap<String, Client>>,
}

struct Client {
   app: String,
   pipe: Pipe,
   nonce: u64,
}

#[derive(Deserialize)]
struct Frame {
   cmd: Option<String>,
   evt: Option<String>,
   nonce: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Activity {
   #[serde(rename = "type")]
   kind: u8,
   #[serde(skip_serializing_if = "Option::is_none")]
   details: Option<String>,
   #[serde(skip_serializing_if = "Option::is_none")]
   state: Option<String>,
   #[serde(skip_serializing_if = "Option::is_none")]
   timestamps: Option<Timestamps>,
   #[serde(skip_serializing_if = "Option::is_none")]
   assets: Option<Assets>,
   #[serde(skip_serializing_if = "Option::is_none")]
   buttons: Option<Vec<Button>>,
   #[serde(skip_serializing_if = "Option::is_none")]
   status_display_type: Option<u8>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Timestamps {
   start: u64,
   #[serde(skip_serializing_if = "Option::is_none")]
   end: Option<u64>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Assets {
   #[serde(skip_serializing_if = "Option::is_none")]
   large_image: Option<String>,
   #[serde(skip_serializing_if = "Option::is_none")]
   large_text: Option<String>,
   #[serde(skip_serializing_if = "Option::is_none")]
   small_image: Option<String>,
   #[serde(skip_serializing_if = "Option::is_none")]
   small_text: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Button {
   label: String,
   url: String,
}

fn error(message: &'static str) -> io::Error {
   io::Error::other(message)
}

#[cfg(unix)]
fn open_pipe() -> io::Result<Pipe> {
   use socket2::{Domain, SockAddr, Socket, Type};

   let roots = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"]
      .into_iter()
      .filter_map(std::env::var_os)
      .chain([std::ffi::OsString::from("/tmp")]);
   for root in roots {
      let root = std::path::PathBuf::from(root);
      if !root.is_absolute() {
         continue;
      }
      for n in 0..10 {
         let path = root.join(format!("discord-ipc-{n}"));
         let Ok(address) = SockAddr::unix(path) else {
            continue;
         };
         let socket = Socket::new(Domain::UNIX, Type::STREAM, None)?;
         socket.set_nonblocking(true)?;
         if socket.connect(&address).is_ok() {
            use std::os::fd::OwnedFd;
            return Ok(Pipe::from(OwnedFd::from(socket)));
         }
      }
   }
   Err(error("Discord's local RPC socket is unavailable"))
}

#[cfg(windows)]
fn open_pipe() -> io::Result<Pipe> {
   use std::{fs::OpenOptions, os::windows::io::AsRawHandle, ptr};

   #[link(name = "kernel32")]
   unsafe extern "system" {
      fn SetNamedPipeHandleState(
         pipe: *mut std::ffi::c_void,
         mode: *const u32,
         max_collection: *const u32,
         collect_timeout: *const u32,
      ) -> i32;
   }

   let pipe_nowait = 1u32;
   for n in 0..10 {
      if let Ok(pipe) = OpenOptions::new()
         .read(true)
         .write(true)
         .open(format!(r"\\.\pipe\discord-ipc-{n}"))
      {
         // SAFETY: pipe is live and mode points to one DWORD. The other arguments are null.
         let mode = unsafe {
            SetNamedPipeHandleState(pipe.as_raw_handle(), &raw const pipe_nowait, ptr::null(), ptr::null())
         };
         if mode != 0 {
            return Ok(pipe);
         }
      }
   }
   Err(error("Discord's local RPC pipe is unavailable"))
}

fn transfer(
   mut remaining: &mut [u8],
   deadline: Instant,
   mut read: impl FnMut(&mut [u8]) -> io::Result<usize>,
) -> io::Result<()> {
   while !remaining.is_empty() {
      match retry(deadline, || read(remaining))? {
         0 => return Err(error("Discord RPC closed the pipe")),
         count => remaining = &mut remaining[count..],
      }
   }
   Ok(())
}

fn retry<T>(deadline: Instant, mut operation: impl FnMut() -> io::Result<T>) -> io::Result<T> {
   loop {
      if Instant::now() >= deadline {
         return Err(error("Discord RPC timed out"));
      }
      match operation() {
         Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
         Err(err)
            if err.kind() == io::ErrorKind::WouldBlock
               || (cfg!(windows) && err.raw_os_error() == Some(232)) =>
         {
            std::thread::sleep(Duration::from_millis(10));
         },
         result => return result,
      }
   }
}

fn write_frame(pipe: &mut Pipe, op: u32, body: &[u8], deadline: Instant) -> io::Result<()> {
   let size = u32::try_from(body.len()).map_err(|_| error("Discord RPC request is too large"))?;
   let mut frame = Vec::with_capacity(8 + body.len());
   frame.extend(op.to_le_bytes());
   frame.extend(size.to_le_bytes());
   frame.extend(body);
   let mut rest = frame.as_slice();
   while !rest.is_empty() {
      let count = retry(deadline, || pipe.write(rest))?;
      if count == 0 {
         return Err(error("Discord RPC closed the pipe"));
      }
      rest = &rest[count..];
   }
   Ok(())
}

fn read_frame(pipe: &mut Pipe, deadline: Instant) -> io::Result<Frame> {
   loop {
      let mut opcode = [0; 4];
      let mut size = [0; 4];
      transfer(&mut opcode, deadline, |buf| pipe.read(buf))?;
      transfer(&mut size, deadline, |buf| pipe.read(buf))?;
      let size = u32::from_le_bytes(size) as usize;
      if size > FRAME_LIMIT {
         return Err(error("Discord RPC response is too large"));
      }
      let mut body = vec![0; size];
      transfer(&mut body, deadline, |buf| pipe.read(buf))?;
      match u32::from_le_bytes(opcode) {
         1 => return serde_json::from_slice(&body).map_err(|_| error("Invalid Discord RPC response")),
         2 => return Err(error("Discord RPC closed the session")),
         3 => write_frame(pipe, 4, &body, deadline)?,
         _ => {},
      }
   }
}

impl Client {
   fn connect(app: String) -> io::Result<Self> {
      let mut pipe = open_pipe()?;
      let deadline = Instant::now() + TIMEOUT;
      let handshake = serde_json::to_vec(&json!({ "v": 1, "client_id": app }))?;
      write_frame(&mut pipe, 0, &handshake, deadline)?;
      let reply = read_frame(&mut pipe, deadline)?;
      if reply.evt.as_deref() != Some("READY") {
         return Err(error("Discord RPC did not accept the connection"));
      }
      Ok(Self { app, pipe, nonce: 0 })
   }

   fn update(&mut self, activity: Option<&Activity>) -> io::Result<()> {
      self.nonce = self.nonce.wrapping_add(1);
      let nonce = self.nonce.to_string();
      let deadline = Instant::now() + TIMEOUT;
      let body = json!({
         "cmd": "SET_ACTIVITY",
         "args": { "pid": std::process::id(), "activity": activity },
         "nonce": nonce,
      });
      write_frame(&mut self.pipe, 1, &serde_json::to_vec(&body)?, deadline)?;
      loop {
         let reply = read_frame(&mut self.pipe, deadline)?;
         if reply.nonce.as_deref() == Some(&nonce) {
            return if reply.cmd.as_deref() == Some("SET_ACTIVITY") && reply.evt.is_none() {
               Ok(())
            } else {
               Err(error("Discord RPC rejected the activity"))
            };
         }
      }
   }
}

impl Presence {
   fn update(&self, slot: String, app: String, activity: &Activity) -> io::Result<()> {
      let mut clients = self.clients.lock().unwrap_or_else(PoisonError::into_inner);
      if self.closed.load(Ordering::Acquire) {
         return Ok(());
      }
      let mut client = match clients.remove(&slot) {
         Some(client) if client.app == app => client,
         previous => {
            if let Some(mut client) = previous {
               let _ = client.update(None);
            }
            if clients.len() >= 8 {
               return Err(error("Too many active Discord RPC sessions"));
            }
            Client::connect(app)?
         },
      };
      client.update(Some(activity))?;
      clients.insert(slot, client);
      drop(clients);
      Ok(())
   }

   fn clear(&self, slot: &str) -> io::Result<()> {
      let client = self.clients.lock().unwrap_or_else(PoisonError::into_inner).remove(slot);
      if let Some(mut client) = client {
         client.update(None)?;
      }
      Ok(())
   }

   pub fn close(self: Arc<Self>) {
      self.closed.store(true, Ordering::Release);
      std::thread::spawn(move || {
         let mut clients = self.clients.lock().unwrap_or_else(PoisonError::into_inner);
         let active = std::mem::take(&mut *clients);
         drop(clients);
         for (_, mut client) in active {
            let _ = client.update(None);
         }
      });
   }
}

pub fn object<'js>(ctx: &Ctx<'js>, plugin: &str, presence: &Arc<Presence>) -> rquickjs::Result<Object<'js>> {
   let object = Object::new(ctx.clone())?;
   let session = Arc::clone(presence);
   let owner = plugin.to_owned();
   object.set(
      "set",
      Function::new(
         ctx.clone(),
         move |ctx: Ctx<'js>, slot: String, app: String, activity: Object<'js>| {
            if slot.is_empty() || slot.len() > 64 || !app.bytes().all(|b| b.is_ascii_digit())
               || app.parse::<u64>().map_or(true, |id| id == 0) {
               return Err(Exception::throw_type(&ctx, "expected an activity slot and application ID"));
            }
            let activity = read_activity(&ctx, activity)?;
            let session = Arc::clone(&session);
            in_background(&ctx, &owner, move || result(session.update(slot, app, &activity)))
         },
      )?,
   )?;
   object.set(
      "subsonicToken",
      Function::new(ctx.clone(), |ctx: Ctx<'js>, password: String| {
         subsonic_token(ctx, &password)
      })?,
   )?;
   let session = Arc::clone(presence);
   let owner = plugin.to_owned();
   object.set(
      "clear",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>, slot: String| {
         let session = Arc::clone(&session);
         in_background(&ctx, &owner, move || result(session.clear(&slot)))
      })?,
   )?;
   Ok(object)
}

fn result(outcome: io::Result<()>) -> Settlement {
   Settlement::Unit(outcome.map_err(|err| err.to_string()))
}

fn read_activity<'js>(ctx: &Ctx<'js>, activity: Object<'js>) -> rquickjs::Result<Activity> {
   let raw = ctx.json_stringify(activity)?
      .ok_or_else(|| Exception::throw_type(ctx, "expected an activity object"))?
      .to_string()?;
   if raw.len() > 8192 {
      return Err(Exception::throw_type(ctx, "activity is too large"));
   }
   let activity: Activity = serde_json::from_str(&raw)
      .map_err(|_| Exception::throw_type(ctx, "invalid activity JSON"))?;
   if !matches!(activity.kind, 0 | 2 | 3 | 5) {
      return Err(Exception::throw_type(ctx, "unsupported activity type"));
   }
   Ok(activity)
}

fn subsonic_token<'js>(ctx: Ctx<'js>, password: &str) -> rquickjs::Result<Object<'js>> {
   use std::fmt::Write as _;

   let mut bytes = [0u8; 12];
   getrandom::fill(&mut bytes)
      .map_err(|_| Exception::throw_internal(&ctx, "could not generate a salt"))?;
   let mut salt = String::with_capacity(bytes.len() * 2);
   for byte in bytes {
      let _ = write!(salt, "{byte:02x}");
   }
   let mut digest = md5::Context::new();
   digest.consume(password.as_bytes());
   digest.consume(salt.as_bytes());
   let credentials = Object::new(ctx)?;
   credentials.set("salt", salt)?;
   credentials.set("token", format!("{:x}", digest.finalize()))?;
   Ok(credentials)
}

#[cfg(all(test, unix))]
mod tests {
   use super::*;
   use serde_json::Value;

   fn fixture_frame(pipe: &mut Pipe) -> (u32, Vec<u8>) {
      let mut header = [0u8; 8];
      pipe.read_exact(&mut header).unwrap();
      let opcode = u32::from_le_bytes(header[..4].try_into().unwrap());
      let size = u32::from_le_bytes(header[4..].try_into().unwrap()) as usize;
      assert!(size <= FRAME_LIMIT);
      let mut body = vec![0; size];
      pipe.read_exact(&mut body).unwrap();
      (opcode, body)
   }

   #[test]
   fn sets_and_clears_activity_after_acknowledgement() {
      let (pipe, mut server) = Pipe::pair().unwrap();
      pipe.set_nonblocking(true).unwrap();
      server.set_read_timeout(Some(TIMEOUT)).unwrap();
      let activity = |display| {
         json!({
            "type": 2,
            "details": "Fixture track",
            "state": "Fixture artist",
            "status_display_type": display,
         })
      };
      let peer = std::thread::spawn(move || {
         for expected in [activity(1), activity(2), Value::Null] {
            let (opcode, packet) = fixture_frame(&mut server);
            assert_eq!(opcode, 1);
            let packet: Value = serde_json::from_slice(&packet).unwrap();
            assert_eq!(packet["cmd"], "SET_ACTIVITY");
            assert_eq!(packet["args"]["activity"], expected);
            let deadline = Instant::now() + TIMEOUT;
            write_frame(&mut server, 3, b"fixture", deadline).unwrap();
            assert_eq!(fixture_frame(&mut server), (4, b"fixture".to_vec()));
            let ack = json!({"cmd": "SET_ACTIVITY", "nonce": packet["nonce"], "evt": null});
            write_frame(&mut server, 1, &serde_json::to_vec(&ack).unwrap(), deadline).unwrap();
         }
      });

      let mut client = Client { app: "123".to_owned(), pipe, nonce: 0 };
      for display in [1, 2] {
         let activity = serde_json::from_value(activity(display)).unwrap();
         client.update(Some(&activity)).unwrap();
      }
      client.update(None).unwrap();
      peer.join().unwrap();
   }

   #[test]
   fn rejects_oversized_frames_without_reading_the_body() {
      let (mut pipe, mut server) = Pipe::pair().unwrap();
      pipe.set_nonblocking(true).unwrap();
      server.write_all(&1u32.to_le_bytes()).unwrap();
      server.write_all(&u32::MAX.to_le_bytes()).unwrap();
      let err = read_frame(&mut pipe, Instant::now() + TIMEOUT).err().unwrap();
      assert_eq!(err.to_string(), "Discord RPC response is too large");
   }
}
