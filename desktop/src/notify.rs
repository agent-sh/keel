//! Native notifications, spoken straight to the desktop's notification
//! service (org.freedesktop.Notifications): one per session, the next
//! replaces it, and a click comes back with the alert it was about and, where
//! the desktop gives one, the token that lets the window come to the front.
//!
//! The daemon hands an alert over only for as long as the app proves it showed
//! it: `shown(ack)` runs once the service returned an id, and never when it
//! did not. Many sessions alerting at once become one notification that says
//! how many, not a column of them.
use gtk::prelude::*;
use gtk::{gio, glib};
use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;

const NAME: &str = "org.freedesktop.Notifications";
const PATH: &str = "/org/freedesktop/Notifications";
/// More sessions than this alerting together are told as one notification.
pub const SEPARATE: usize = 3;
/// The key of the one notification that stands for many.
const MANY: &str = "\u{1}many";

/// What the daemon wants back once the service took a notification.
type Ack = (u64, String);

/// One notification as it is sent.
struct Note {
    app_id: String,
    alert: String,
    title: String,
    body: String,
    icon: String,
    urgent: bool,
    silent: bool,
}

/// The place of one notification on the desktop: a session's, or the one that stands for many.
/// One call is under way at a time, since the id that replaces or closes the notification is
/// known only from its answer: what comes meanwhile waits here.
#[derive(Default)]
struct Slot {
    id: Option<u32>,
    sending: bool,
    /// The newest content that came while a call was under way.
    next: Option<Note>,
    /// It was taken down while a call was under way: closed when the answer names it.
    gone: bool,
    /// What the call under way is to be acknowledged for, and what the content that waits is.
    acks: Vec<Ack>,
    later: Vec<Ack>,
}

/// What is to be done at the notification service, and for the daemon, after a change.
enum Do {
    Send { slot: String, replaces: u32, note: Note },
    Close(u32),
    Acked(Ack),
}

#[derive(Default)]
struct Shown {
    /// key -> its notification.
    slots: HashMap<String, Slot>,
    /// id -> the alert a click on it is about ("" for the one that stands for many: it opens the inbox).
    alerts: HashMap<u32, String>,
    /// id -> the activation token that came with its click.
    tokens: HashMap<u32, String>,
    /// The sessions with an alert up, shown each by itself or together.
    keys: BTreeSet<String>,
    many: bool,
    markup: bool,
}

impl Shown {
    fn send(&mut self, slot: &str, note: Note, ack: Option<Ack>) -> Option<Do> {
        let at = self.slots.entry(slot.to_string()).or_default();
        at.gone = false;
        if at.sending {
            at.later.extend(ack);
            at.next = Some(note);
            return None;
        }
        at.sending = true;
        at.acks.extend(ack);
        Some(Do::Send { slot: slot.to_string(), replaces: at.id.unwrap_or(0), note })
    }

    fn take_down(&mut self, slot: &str) -> Option<Do> {
        let at = self.slots.get_mut(slot)?;
        if at.sending {
            at.next = None;
            at.gone = true;
            return None;
        }
        let id = self.slots.remove(slot)?.id?;
        self.alerts.remove(&id);
        Some(Do::Close(id))
    }

    /// The service answered a call: the id of the notification, or None when it took none.
    fn answered(&mut self, slot: &str, alert: String, id: Option<u32>) -> Vec<Do> {
        let Some(at) = self.slots.get_mut(slot) else { return Vec::new() };
        at.sending = false;
        // Only a notification the service took is acknowledged: with no service, or one that refused, the daemon shows the alert itself.
        let mut acks = std::mem::replace(&mut at.acks, std::mem::take(&mut at.later));
        if let Some(id) = id {
            at.id = Some(id);
            self.alerts.insert(id, alert);
            if at.gone {
                // Handled before it was sent: nothing is left for the daemon to show.
                acks.append(&mut at.acks);
            }
        } else {
            acks.clear();
        }
        let mut then: Vec<Do> = acks.into_iter().map(Do::Acked).collect();
        let (next, gone, known) = (at.next.take(), at.gone, at.id.is_some());
        if gone {
            then.extend(self.take_down(slot));
        } else if let Some(note) = next {
            then.extend(self.send(slot, note, None));
        } else if !known {
            self.slots.remove(slot);
        }
        then
    }

    /// An alert for the session `key`: shown by itself, or as part of the one that stands for many.
    fn show(&mut self, key: &str, mut note: Note, ack: Option<Ack>) -> Vec<Do> {
        let as_many = together(&self.keys, self.many, key);
        self.keys.insert(key.to_string());
        if !as_many {
            return self.send(key, note, ack).into_iter().collect();
        }
        let mut then = Vec::new();
        if !self.many {
            self.many = true;
            let singles: Vec<String> = self.slots.keys().filter(|k| k.as_str() != MANY).cloned().collect();
            then.extend(singles.iter().filter_map(|k| self.take_down(k)));
        }
        let (title, body) = many_words(self.keys.len(), &note.title);
        note = Note { alert: String::new(), title, body, icon: String::new(), ..note };
        then.extend(self.send(MANY, note, ack));
        then
    }

    fn withdraw(&mut self, key: &str) -> Option<Do> {
        self.keys.remove(key);
        if !self.many {
            return self.take_down(key);
        }
        if self.keys.is_empty() {
            self.many = false;
            return self.take_down(MANY);
        }
        let (title, _) = many_words(self.keys.len(), "");
        self.send(MANY, Note { app_id: crate::APP_ID.into(), alert: String::new(), title, body: String::new(), icon: String::new(), urgent: false, silent: false }, None)
    }

    /// The desktop closed a notification (the owner's click, or theirs to dismiss it).
    fn closed(&mut self, id: u32) {
        self.alerts.remove(&id);
        self.tokens.remove(&id);
        let Some(key) = self.slots.iter().find(|(_, at)| at.id == Some(id)).map(|(k, _)| k.clone()) else { return };
        if let Some(at) = self.slots.get_mut(&key).filter(|at| at.sending) {
            // Newer content is on its way: it comes up as a notification of its own.
            at.id = None;
            return;
        }
        self.slots.remove(&key);
        if key == MANY {
            self.keys.clear();
            self.many = false;
        } else {
            self.keys.remove(&key);
        }
    }
}

#[derive(Clone)]
pub struct Notifier {
    conn: gio::DBusConnection,
    shown: Rc<RefCell<Shown>>,
    on_shown: Rc<dyn Fn((u64, String))>,
}

/// The hints of one notification: whose it is, how urgent, and whether it keeps quiet
/// (the owner turned its sound off in Settings > Alerts).
pub fn hints(app_id: &str, urgent: bool, silent: bool) -> HashMap<String, glib::Variant> {
    let mut h = HashMap::from([("desktop-entry".to_string(), app_id.to_variant()), ("urgency".to_string(), (if urgent { 2u8 } else { 1u8 }).to_variant())]);
    if silent {
        h.insert("suppress-sound".to_string(), true.to_variant());
    }
    h
}

/// The picture a notification carries: the daemon's own file for the session's helper (its face), when it is a
/// picture on this machine's disk, else the app's own icon. Never a name or an address the daemon was handed.
pub fn icon_of(app_id: &str, icon: &str) -> String {
    let p = std::path::Path::new(icon);
    let picture = p.extension().and_then(|e| e.to_str()).is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp"));
    if p.is_absolute() && picture && !icon.contains('\0') && p.is_file() { icon.to_string() } else { app_id.to_string() }
}

/// A body as text for a service that reads markup: what a session wrote stays words.
pub fn plain(body: &str, markup: bool) -> String {
    if markup { body.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;") } else { body.to_string() }
}

/// Whether an alert for `key` is shown by itself or as part of the one that stands for many.
pub fn together(keys: &BTreeSet<String>, many: bool, key: &str) -> bool {
    many || (!keys.contains(key) && keys.len() >= SEPARATE)
}

/// The words of the notification that stands for many.
pub fn many_words(count: usize, latest: &str) -> (String, String) {
    (format!("{count} sessions need you"), format!("Latest: {latest}"))
}

impl Notifier {
    /// `on_click(alert, token)` runs when the owner clicks a notification (an
    /// empty alert: the one for many). `on_shown(ack)` runs when the service
    /// took a notification the daemon wants acknowledged.
    #[allow(deprecated)]
    pub fn new(conn: &gio::DBusConnection, on_click: impl Fn(String, Option<String>) + 'static, on_shown: impl Fn((u64, String)) + 'static) -> Self {
        let shown = Rc::new(RefCell::new(Shown::default()));
        let s = shown.clone();
        conn.signal_subscribe(Some(NAME), Some(NAME), None, Some(PATH), None, gio::DBusSignalFlags::NONE, move |_, _, _, _, signal, params| {
            let Some(id) = params.child_value(0).get::<u32>() else { return };
            match signal {
                // The token comes just before the click it belongs to.
                "ActivationToken" => {
                    if let Some(t) = params.child_value(1).get::<String>() {
                        s.borrow_mut().tokens.insert(id, t);
                    }
                }
                "ActionInvoked" => {
                    let (alert, token) = {
                        let mut sh = s.borrow_mut();
                        (sh.alerts.get(&id).cloned(), sh.tokens.remove(&id))
                    };
                    if let Some(alert) = alert {
                        on_click(alert, token);
                    }
                }
                "NotificationClosed" => s.borrow_mut().closed(id),
                _ => {}
            }
        });
        // Whether the service reads markup in a body: then what a session wrote is escaped.
        let s = shown.clone();
        conn.call(Some(NAME), PATH, NAME, "GetCapabilities", None, None, gio::DBusCallFlags::NONE, 3000, gio::Cancellable::NONE, move |r| {
            if let Some(caps) = r.ok().and_then(|v| v.child_value(0).get::<Vec<String>>()) {
                s.borrow_mut().markup = caps.iter().any(|c| c == "body-markup");
            }
        });
        Self { conn: conn.clone(), shown, on_shown: Rc::new(on_shown) }
    }

    fn run(&self, then: impl IntoIterator<Item = Do>) {
        for what in then {
            match what {
                Do::Send { slot, replaces, note } => self.send(slot, replaces, note),
                Do::Close(id) => self.close(id),
                Do::Acked(ack) => (self.on_shown)(ack),
            }
        }
    }

    fn send(&self, slot: String, replaces: u32, note: Note) {
        let markup = self.shown.borrow().markup;
        let args = ("Keel", replaces, icon_of(&note.app_id, &note.icon).as_str(), note.title.as_str(), plain(&note.body, markup).as_str(), vec!["default", "Open"], hints(&note.app_id, note.urgent, note.silent), -1i32).to_variant();
        let me = self.clone();
        self.conn.call(Some(NAME), PATH, NAME, "Notify", Some(&args), None, gio::DBusCallFlags::NONE, 5000, gio::Cancellable::NONE, move |r| {
            let id = r.ok().and_then(|v| v.child_value(0).get::<u32>());
            let then = me.shown.borrow_mut().answered(&slot, note.alert, id);
            me.run(then);
        });
    }

    pub fn show(&self, app_id: &str, key: &str, alert: &str, title: &str, body: &str, icon: &str, urgent: bool, silent: bool, ack: Option<Ack>) {
        let note = Note { app_id: app_id.into(), alert: alert.into(), title: title.into(), body: body.into(), icon: icon.into(), urgent, silent };
        let then = self.shown.borrow_mut().show(key, note, ack);
        self.run(then);
    }

    pub fn withdraw(&self, key: &str) {
        let then = self.shown.borrow_mut().withdraw(key);
        self.run(then);
    }

    /// Takes down every notification the app showed: after it quits nothing would answer their click.
    pub fn withdraw_all(&self) {
        let then: Vec<Do> = {
            let mut sh = self.shown.borrow_mut();
            sh.keys.clear();
            sh.many = false;
            let all: Vec<String> = sh.slots.keys().cloned().collect();
            all.iter().filter_map(|k| sh.take_down(k)).collect()
        };
        self.run(then);
    }

    fn close(&self, id: u32) {
        self.conn.call(Some(NAME), PATH, NAME, "CloseNotification", Some(&(id,).to_variant()), None, gio::DBusCallFlags::NONE, 3000, gio::Cancellable::NONE, |_| {});
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_notification_names_its_app_and_urgency() {
        let h = hints("io.example.App", true, false);
        assert_eq!(h["desktop-entry"].get::<String>().as_deref(), Some("io.example.App"));
        assert_eq!(h["urgency"].get::<u8>(), Some(2));
        assert_eq!(hints("io.example.App", false, false)["urgency"].get::<u8>(), Some(1));
        // Sound is the service's own unless the owner turned it off.
        assert!(!h.contains_key("suppress-sound"));
        assert_eq!(hints("io.example.App", false, true)["suppress-sound"].get::<bool>(), Some(true));
    }

    #[test]
    fn the_icon_is_the_daemons_picture_on_this_disk_else_the_apps_own() {
        let dir = std::env::temp_dir().join(format!("keel-icon-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let face = dir.join("avatar.png");
        std::fs::write(&face, b"png").unwrap();
        let text = dir.join("note.txt");
        std::fs::write(&text, b"x").unwrap();
        let app = "io.example.App";
        assert_eq!(icon_of(app, face.to_str().unwrap()), face.to_str().unwrap());
        // No picture, no such file, a relative path, a file that is no picture, an address: the app's own icon.
        assert_eq!(icon_of(app, ""), app);
        assert_eq!(icon_of(app, dir.join("none.png").to_str().unwrap()), app);
        assert_eq!(icon_of(app, "avatar.png"), app);
        assert_eq!(icon_of(app, text.to_str().unwrap()), app);
        assert_eq!(icon_of(app, "https://example.com/a.png"), app);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_call_has_the_services_signature() {
        let args = ("Keel", 0u32, "io.example.App", "t", "b", vec!["default", "Open"], hints("io.example.App", false, false), -1i32).to_variant();
        assert_eq!(args.type_().as_str(), "(susssasa{sv}i)");
    }

    #[test]
    fn what_a_session_wrote_is_never_markup() {
        assert_eq!(plain("<b>rm -rf</b> & more", true), "&lt;b&gt;rm -rf&lt;/b&gt; &amp; more");
        assert_eq!(plain("<b>rm -rf</b> & more", false), "<b>rm -rf</b> & more");
    }

    /// A notification service that answers when told to: what is on its screen, by id, and the calls it has not answered.
    #[derive(Default)]
    struct Service {
        shown: Shown,
        up: std::collections::BTreeMap<u32, String>,
        waiting: std::collections::VecDeque<(String, u32, Note)>,
        ids: u32,
        acks: Vec<u64>,
    }

    impl Service {
        fn run(&mut self, then: impl IntoIterator<Item = Do>) {
            for what in then {
                match what {
                    Do::Send { slot, replaces, note } => self.waiting.push_back((slot, replaces, note)),
                    Do::Close(id) => drop(self.up.remove(&id)),
                    Do::Acked((n, _)) => self.acks.push(n),
                }
            }
        }
        fn alert(&mut self, key: &str, n: u64) {
            let note = Note { app_id: "a".into(), alert: format!("al{n}"), title: format!("T{n}"), body: String::new(), icon: String::new(), urgent: false, silent: false };
            let then = self.shown.show(key, note, Some((n, "st".into())));
            self.run(then);
        }
        fn withdraw(&mut self, key: &str) {
            let then = self.shown.withdraw(key);
            self.run(then);
        }
        /// Answers the oldest call; `takes`: with a notification on screen.
        fn answer(&mut self, takes: bool) {
            let (slot, replaces, note) = self.waiting.pop_front().unwrap();
            let id = takes.then(|| if self.up.contains_key(&replaces) { replaces } else { self.ids += 1; self.ids });
            if let Some(id) = id {
                self.up.insert(id, note.title);
            }
            let then = self.shown.answered(&slot, note.alert, id);
            self.run(then);
        }
        /// What is on screen once every call was answered.
        fn settled(&mut self) -> Vec<String> {
            while !self.waiting.is_empty() {
                self.answer(true);
            }
            self.up.values().cloned().collect()
        }
    }

    // The review's cases: what came before the service had answered left notifications nobody took down.
    #[test]
    fn what_comes_before_the_service_answers_leaves_no_notification_behind() {
        // Two alerts of one session are one notification, the newer one; both are acknowledged, and its click is the newer's.
        let mut s = Service::default();
        s.alert("s1", 1);
        s.alert("s1", 2);
        assert_eq!(s.settled(), ["T2"]);
        assert_eq!((s.acks.clone(), s.shown.alerts[&1].as_str()), (vec![1, 2], "al2"));
        s.withdraw("s1");
        assert!(s.settled().is_empty());
        // Read before it was up: it does not stay.
        s.alert("s1", 3);
        s.withdraw("s1");
        assert!(s.settled().is_empty() && s.shown.slots.is_empty());
        // And an alert after that is shown.
        s.alert("s1", 4);
        s.withdraw("s1");
        s.alert("s1", 5);
        assert_eq!(s.settled(), ["T5"]);
        assert_eq!(s.acks, [1, 2, 3, 4, 5]);
        // Many at once are the one that stands for them.
        let mut s = Service::default();
        for n in 1..=5 {
            s.alert(&format!("s{n}"), n);
        }
        assert_eq!(s.settled(), ["5 sessions need you"]);
        s.acks.sort();
        assert_eq!(s.acks, [1, 2, 3, 4, 5]);
        for n in 1..=5 {
            s.withdraw(&format!("s{n}"));
        }
        assert!(s.settled().is_empty());
    }

    #[test]
    fn a_notification_the_service_did_not_take_is_not_acknowledged() {
        let mut s = Service::default();
        s.alert("s1", 1);
        s.answer(false);
        assert!(s.acks.is_empty() && s.shown.slots.is_empty());
        s.alert("s1", 2);
        assert_eq!((s.settled(), s.acks.clone()), (vec!["T2".to_string()], vec![2]));
        // The first is taken and the content after it is not: only the first is acknowledged.
        s.alert("s2", 7);
        s.alert("s2", 8);
        s.answer(true);
        s.answer(false);
        assert_eq!(s.acks, [2, 7]);
        s.withdraw("s2");
        // Dismissed while the next is on its way: the next comes up.
        s.alert("s1", 3);
        s.up.clear();
        s.shown.closed(1);
        assert_eq!(s.settled(), ["T3"]);
    }

    // The review's case: forty sessions alerting at once gave forty notifications.
    #[test]
    fn many_sessions_alerting_together_are_one_notification() {
        let mut keys = BTreeSet::new();
        let mut separate = 0;
        let mut many = false;
        for n in 0..40 {
            let key = format!("s{n}");
            if together(&keys, many, &key) { many = true } else { separate += 1 }
            keys.insert(key);
        }
        assert_eq!(separate, SEPARATE);
        assert!(many);
        // A session that already has its own notification replaces it, however many others there are.
        let three: BTreeSet<String> = ["a", "b", "c"].iter().map(|s| s.to_string()).collect();
        assert!(!together(&three, false, "a"));
        assert!(together(&three, false, "d"));
        assert_eq!(many_words(40, "Approve Bash").0, "40 sessions need you");
    }
}
