//! The desktop share of the `phoenix` object: `phoenix.ui` and message
//! accessories, and `phoenix.native` for the console.

pub mod commands;
pub mod fonts;
pub mod native;
pub mod themes;
pub mod ui;

use std::{
   cell::RefCell,
   collections::{
      BTreeMap,
      HashMap,
   },
   sync::Arc,
};

use phoenix_ui_desktop::Shortcut;
use rquickjs::{
   Ctx,
   Function,
   JsLifetime,
   Object,
};

use crate::{
   accessories,
   call_idle::{
      self,
      Timer,
   },
   composer,
   context_menu,
   counts::{
      self,
      Count,
   },
   double_click,
   emoji,
   forward,
   js::{
      commands::Registered,
      ui::{
         DesktopAccessory,
         DesktopAction,
         DesktopMember,
      },
   },
   limits,
   members::Place,
   presence::{
      self,
      Presence,
   },
   rail,
   server_tooltip,
   shortcuts,
   sidebar,
   spotify::{
      self,
      Tweak,
   },
   sticker,
   stream,
   toolbar,
};

/// What plugins registered with the desktop UI, kept in the runtime's userdata
/// next to the core's registry.
#[derive(Default)]
pub struct Desktop<'js> {
   presence: RefCell<BTreeMap<String, Arc<Presence>>>,
   /// `phoenix.ui.addMessageAccessory` callbacks.
   pub accessories:      RefCell<Vec<DesktopAccessory<'js>>>,
   /// `phoenix.ui.addMemberDecoration` callbacks.
   pub members:          RefCell<Vec<DesktopMember<'js>>>,
   /// `phoenix.ui.addMessageHeaderDecoration` callbacks.
   pub headers:          RefCell<Vec<DesktopMember<'js>>>,
   /// `phoenix.ui.addServerTooltip` callbacks.
   pub server_tooltips:  RefCell<Vec<DesktopMember<'js>>>,
   /// `phoenix.ui.addMessageAction` callbacks.
   pub actions:          RefCell<Vec<DesktopAction<'js>>>,
   /// `phoenix.ui.addGifAction` callbacks, `visible` unused.
   pub gif_actions:      RefCell<Vec<DesktopAction<'js>>>,
   /// The `phoenix.ui.setGifFavoritesSearch` function, by id and plugin. The
   /// latest plugin to set one wins.
   pub gif_search:       RefCell<Option<(u64, String, Function<'js>)>>,
   /// Active `phoenix.ui.openPage` button callbacks, keyed by button ID.
   pub page_buttons:     RefCell<HashMap<u64, (u64, String, Function<'js>)>>,
   /// `phoenix.ui.notify` `onPress` callbacks, keyed by banner ID.
   pub notices:          RefCell<HashMap<u64, (String, Function<'js>)>>,
   /// `phoenix.messages.onEmojiPick` handlers by id and plugin. Desktop has
   /// no picker presses to give them, only the unlock they turn on.
   pub emoji_pickers:    RefCell<Vec<(u64, String)>>,
   /// `phoenix.messages.onStickerPick` handlers by id and plugin.
   pub sticker_pickers:  RefCell<Vec<(u64, String, Function<'js>)>>,
   /// Holds by id and plugin for `phoenix.messages.allowLongMessages`.
   pub long_pastes:      RefCell<Vec<(u64, String)>>,
   /// `phoenix.ui.onEvent("rowDoubleTap")` handlers by id and plugin.
   pub double_taps:      RefCell<Vec<(u64, String, Function<'js>)>>,
   /// `phoenix.ui.hide` holds by id and plugin.
   pub hides:            RefCell<Vec<(u64, String)>>,
   /// `phoenix.ui.collapseChannels` holds by id and plugin.
   pub collapses:        RefCell<Vec<(u64, String)>>,
   /// `phoenix.spotify` holds by id, plugin and tweak.
   pub spotify:          RefCell<Vec<(u64, String, Tweak)>>,
   /// `phoenix.ui.disableForwardFollow` holds by id and plugin.
   pub forward_follows: RefCell<Vec<(u64, String)>>,
   /// `phoenix.ui.addHeaderButton` handlers by id and plugin.
   pub header_buttons:   RefCell<Vec<(u64, String, Function<'js>)>>,
   /// `phoenix.ui.addComposerButton` presses by id and plugin.
   pub composer_buttons: RefCell<Vec<(u64, String, Function<'js>)>>,
   /// `phoenix.ui.addShortcut` handlers by id and plugin.
   pub shortcuts:        RefCell<Vec<(u64, String, Shortcut, Function<'js>)>>,
   /// `phoenix.ui.hideCount` holds by id and plugin.
   pub hidden_counts:    RefCell<Vec<(u64, String, Count)>>,
   /// `phoenix.ui.disableCallIdle` holds by id and plugin.
   pub idle_off:         RefCell<Vec<(u64, String, Timer)>>,
   /// `phoenix.commands.register` commands by lowercase name.
   pub commands:         RefCell<HashMap<String, Registered<'js>>>,
   /// `phoenix.stream.unlockQuality` handles by id and plugin.
   pub stream_unlocks:     RefCell<Vec<(u64, String)>>,
   /// `phoenix.appearance.unlockNitro` handles by id and plugin.
   pub appearance_unlocks: RefCell<Vec<(u64, String)>>,
   /// `phoenix.ui.folderColumn` handles by id and plugin.
   pub folder_columns:     RefCell<Vec<(u64, String)>>,
}

impl<'js> Desktop<'js> {
   /// The decorations `place` draws.
   pub const fn decorations(&self, place: Place) -> &RefCell<Vec<DesktopMember<'js>>> {
      match place {
         Place::Members => &self.members,
         Place::Headers => &self.headers,
      }
   }
}

// SAFETY: every field is bound to 'js, and Changed swaps exactly that lifetime.
unsafe impl<'js> JsLifetime<'js> for Desktop<'js> {
   type Changed<'to> = Desktop<'to>;
}

pub fn add_presence<'js>(
   ctx: &Ctx<'js>,
   plugin: &str,
   api: &Object<'js>,
) -> rquickjs::Result<()> {
   let registry = ctx
      .userdata::<Desktop<'js>>()
      .ok_or_else(|| rquickjs::Exception::throw_internal(ctx, "no desktop registry"))?;
   let presence = Arc::new(Presence::default());
   api.set("presence", presence::object(ctx, plugin, &presence)?)?;
   registry.presence.borrow_mut().insert(plugin.to_owned(), presence);
   Ok(())
}

/// Drops the server tooltip lines `name` added, and repaints the tooltip on
/// screen without them.
fn unload_server_tooltips(registry: &Desktop<'_>, name: &str) {
   let mut tooltips = registry.server_tooltips.borrow_mut();
   let before = tooltips.len();
   tooltips.retain(|entry| entry.plugin != name);
   if tooltips.len() != before {
      server_tooltip::set_active_count(tooltips.len());
      server_tooltip::clear_cache();
   }
}

/// Drops the accessories, member decorations, server tooltip lines, context
/// menu actions, open page callbacks, banners, emoji pick handlers, hidden
/// counts, call idle holds, sidebar collapses, header and composer buttons and
/// shortcuts `name` registered and redraws Discord without them.
#[expect(clippy::too_many_lines, reason = "one cleanup per kind of registration")]
pub fn unload(ctx: &Ctx<'_>, name: &str) {
   let Some(registry) = ctx.userdata::<Desktop<'_>>() else {
      return;
   };
   if let Some(presence) = registry.presence.borrow_mut().remove(name) {
      presence.close();
   }
   let mut list = registry.accessories.borrow_mut();
   let before = list.len();
   list.retain(|entry| entry.plugin != name);
   if list.len() != before {
      accessories::set_active_count(list.len());
      accessories::clear_cache();
      accessories::invalidate_discord_windows();
   }
   drop(list);

   unload_server_tooltips(&registry, name);

   for place in [Place::Members, Place::Headers] {
      let mut decorations = registry.decorations(place).borrow_mut();
      let before = decorations.len();
      decorations.retain(|entry| entry.plugin != name);
      if decorations.len() != before {
         place.decorations().set_active_count(decorations.len());
         place.decorations().clear_cache();
         accessories::invalidate_discord_windows();
      }
   }

   let mut actions = registry.actions.borrow_mut();
   let before_actions = actions.len();
   actions.retain(|entry| entry.plugin != name);
   if actions.len() != before_actions {
      let meta = actions.iter().map(DesktopAction::meta).collect();
      context_menu::sync_actions(meta);
   }
   drop(actions);

   unload_gifs(&registry, name);

   registry
      .page_buttons
      .borrow_mut()
      .retain(|_, (_, plugin, _)| plugin != name);
   registry
      .notices
      .borrow_mut()
      .retain(|_, (plugin, _)| plugin != name);
   crate::notices::remove_plugin(name);

   let mut pickers = registry.emoji_pickers.borrow_mut();
   pickers.retain(|(_, plugin)| plugin != name);
   emoji::unlock(!pickers.is_empty());
   drop(pickers);

   registry.sticker_pickers.borrow_mut().retain(|(_, plugin, _)| plugin != name);
   sticker::set_active(!registry.sticker_pickers.borrow().is_empty());

   let mut taps = registry.double_taps.borrow_mut();
   taps.retain(|(_, plugin, _)| plugin != name);
   double_click::set_active(!taps.is_empty());
   drop(taps);

   registry.hides.borrow_mut().retain(|(_, plugin)| {
      let held = plugin == name;
      if held {
         composer::hide_gift(false);
      }
      !held
   });

   registry.collapses.borrow_mut().retain(|(_, plugin)| {
      let held = plugin == name;
      if held {
         sidebar::collapse(false);
      }
      !held
   });

   registry.spotify.borrow_mut().retain(|&(_, ref plugin, tweak)| {
      let held = plugin == name;
      if held {
         spotify::release(tweak);
      }
      !held
   });

   registry.forward_follows.borrow_mut().retain(|(_, plugin)| {
      let held = plugin == name;
      if held {
         forward::disable(false);
      }
      !held
   });

   registry
      .header_buttons
      .borrow_mut()
      .retain(|(id, plugin, _)| {
         let held = plugin == name;
         if held {
            toolbar::remove(*id);
         }
         !held
      });

   ui::unload_composer_buttons(&registry, name);

   registry
      .shortcuts
      .borrow_mut()
      .retain(|(_, plugin, shortcut, _)| {
         let held = plugin == name;
         if held {
            shortcuts::release(*shortcut);
         }
         !held
      });

   let mut hidden = registry.hidden_counts.borrow_mut();
   hidden.retain(|(_, plugin, _)| plugin != name);
   counts::hide(hidden.iter().map(|&(.., count)| count));

   let mut off = registry.idle_off.borrow_mut();
   off.retain(|(_, plugin, _)| plugin != name);
   call_idle::turn_off(off.iter().map(|&(.., timer)| timer));

   let mut pastes = registry.long_pastes.borrow_mut();
   pastes.retain(|(_, plugin)| plugin != name);
   limits::allow(!pastes.is_empty());
   drop(pastes);

   let mut columns = registry.folder_columns.borrow_mut();
   columns.retain(|(_, plugin)| plugin != name);
   rail::enable(!columns.is_empty());

   commands::unload(&registry, name);
   fonts::unload(name);
   themes::unload(name);
   let mut stream_unlocks = registry.stream_unlocks.borrow_mut();
   stream_unlocks.retain(|(_, plugin)| plugin != name);
   stream::unlock(!stream_unlocks.is_empty());
   drop(stream_unlocks);

   let mut appearance_unlocks = registry.appearance_unlocks.borrow_mut();
   appearance_unlocks.retain(|(_, plugin)| plugin != name);
   stream::unlock_appearance(!appearance_unlocks.is_empty());
}

/// Drops `name`'s GIF picker registrations.
fn unload_gifs(registry: &Desktop<'_>, name: &str) {
   let mut gif_actions = registry.gif_actions.borrow_mut();
   let before = gif_actions.len();
   gif_actions.retain(|entry| entry.plugin != name);
   if gif_actions.len() != before {
      crate::gif_menu::sync_actions(gif_actions.iter().map(ui::gif_meta).collect());
   }
   drop(gif_actions);

   let mut gif_search = registry.gif_search.borrow_mut();
   if gif_search.as_ref().is_some_and(|(_, plugin, _)| plugin == name) {
      *gif_search = None;
      crate::gif_search::set_active(false);
   }
}
