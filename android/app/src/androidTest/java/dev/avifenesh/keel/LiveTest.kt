package dev.avifenesh.keel

import android.app.Notification
import android.app.NotificationManager
import android.service.notification.StatusBarNotification
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// The lasting notification: one, ongoing and silent, while something runs or waits, replaced by each
// update, and gone when nothing does.
class LiveTest {
    private val ctx = InstrumentationRegistry.getInstrumentation().targetContext
    private val nm = ctx.getSystemService(NotificationManager::class.java)
    private fun shown() = nm.activeNotifications.filter { it.tag == Notify.LIVE }
    // The notification service takes a post or a cancel on its own thread: what it shows is read once it
    // got there (5 s at most, then the test reads what is shown).
    private fun settled(ok: (List<StatusBarNotification>) -> Boolean): List<StatusBarNotification> {
        val end = System.currentTimeMillis() + 5_000
        var s = shown()
        while (!ok(s) && System.currentTimeMillis() < end) { Thread.sleep(20); s = shown() }
        return s
    }
    private fun title(s: List<StatusBarNotification>) = s.singleOrNull()?.notification?.extras?.getString(Notification.EXTRA_TITLE)

    @Test fun oneOngoingNotificationWhileSomethingRunsGoneWhenNothingDoes() {
        // A fresh install has not been granted notifications yet (Android 13 and later ask).
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(ctx.packageName, android.Manifest.permission.POST_NOTIFICATIONS)
        Notify.channels(ctx)
        Notify.live(ctx, Live(2, 1, "2 sessions working · 1 needs you", "Fix the build · Docs", System.currentTimeMillis() - 60_000))
        val first = settled { title(it) == "2 sessions working · 1 needs you" }.single().notification
        assertTrue("it stays until nothing runs", first.flags and Notification.FLAG_ONGOING_EVENT != 0)
        assertEquals("2 sessions working · 1 needs you", first.extras.getString(Notification.EXTRA_TITLE))
        assertEquals(Notify.LIVE, first.channelId)
        assertEquals(NotificationManager.IMPORTANCE_LOW, nm.getNotificationChannel(Notify.LIVE).importance)
        // An update replaces it: still one.
        Notify.live(ctx, Live(1, 0, "1 session working", "Docs"))
        assertEquals("1 session working", title(settled { title(it) == "1 session working" }))
        Notify.live(ctx, Live(0, 0, "", ""))
        assertEquals(0, settled { it.isEmpty() }.size)
    }

    @Test fun aLivePushWhileTheAppIsInFrontPutsNothingUp() {
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(ctx.packageName, android.Manifest.permission.POST_NOTIFICATIONS)
        Notify.channels(ctx)
        val was = Ui.inFront
        val conn = Hub.conn.value
        try {
            Notify.live(ctx, Live(0, 0, "", ""))
            assertEquals(0, settled { it.isEmpty() }.size)
            Ui.inFront = true
            Hub.conn.value = Conn.LIVE
            assertFalse("in front, a push puts nothing up", Notify.livePush(ctx, Live(1, 0, "1 session working", "Docs")))
            // In the back: it is shown; back in front, the push that says nothing runs takes it down.
            Ui.inFront = false
            assertTrue(Notify.livePush(ctx, Live(1, 0, "1 session working", "Docs")))
            assertEquals("1 session working", title(settled { it.size == 1 }))
            Ui.inFront = true
            assertTrue(Notify.livePush(ctx, Live(0, 0, "", "")))
            assertEquals(0, settled { it.isEmpty() }.size)
            // In front but out of the computer's reach, the app does not show it: the push does.
            Hub.conn.value = Conn.RETRYING
            assertTrue(Notify.livePush(ctx, Live(1, 0, "1 session working", "Docs")))
        } finally { Ui.inFront = was; Hub.conn.value = conn; Notify.live(ctx, Live(0, 0, "", "")) }
    }

    // The daemon told it once and saw no stream of this phone: it would not tell it again.
    @Test fun openedOutOfReachTheAppLeavesItUpAndOnceLevelTakesItDown() {
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(ctx.packageName, android.Manifest.permission.POST_NOTIFICATIONS)
        Notify.channels(ctx)
        var reach = false
        val d = Daemon { if (!reach) it.drop() else if (it.path.startsWith("/v1/events")) it.stream(Daemon.hello(3, "s-1")) else it.json(200, "{}") }
        try {
            Hub.reset(); Prefs.clear(); Keys.ensure()
            Prefs.base = d.base; Prefs.token = "t-1"
            Notify.live(ctx, Live(1, 0, "1 session working", "Docs"))
            assertEquals(1, settled { it.size == 1 }.size)
            ActivityScenario.launch(MainActivity::class.java).use { s ->
                Daemon.until("a stream that fails") { d.asked("/v1/events").size > 1 }
                s.moveToState(Lifecycle.State.CREATED)
                Thread.sleep(500)
                assertEquals("1 session working", title(shown()))
                reach = true
                s.moveToState(Lifecycle.State.RESUMED)
                Daemon.until("the stream") { Hub.conn.value == Conn.LIVE }
                assertEquals(0, settled { it.isEmpty() }.size)
            }
        } finally { Hub.reset(); Prefs.clear(); Keys.reset(); d.close(); Notify.live(ctx, Live(0, 0, "", "")) }
    }
}
