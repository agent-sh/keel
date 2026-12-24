package dev.avifenesh.keel

import androidx.test.platform.app.InstrumentationRegistry
import dev.avifenesh.keel.Daemon.Companion.hello
import dev.avifenesh.keel.Daemon.Companion.until
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import kotlin.concurrent.thread

// The connection to a daemon, against one on this phone's loopback: where the stream opens from,
// which refusals end it, and what a request says when its connection is lost.
class StreamTest {
    private val daemons = mutableListOf<Daemon>()
    private fun daemon(answer: (Got) -> Unit) = Daemon(answer).also { daemons += it }

    @Before fun pairing() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        Prefs.init(ctx); Cache.init(ctx)
        clear()
        Keys.ensure()
    }
    @After fun clear() {
        Hub.reset(); Prefs.clear(); Keys.reset()
        daemons.forEach { it.close() }
    }
    private fun pairedWith(d: Daemon) { Prefs.base = d.base; Prefs.token = "t-1" }

    /** The app's process is new: nothing was restored in it yet. */
    private fun newProcess() = Hub::class.java.getDeclaredField("restored").run { isAccessible = true; setBoolean(Hub, false) }

    @Test fun aColdStartOpensTheStreamFromTheKeptPlaceHoweverLongTheReadTakes() {
        val d = daemon { if (it.path.startsWith("/v1/events")) it.stream(hello(51, "s-1")) else it.json(200, "{}") }
        pairedWith(d)
        Cache.save(Daemon.sync(50, "s-1"))
        newProcess()
        // The kept sync is still being read (its lock is held here) when the screen starts the stream.
        val first = synchronized(Cache) {
            thread { Hub.restore() }.also { Thread.sleep(200); Hub.start(); Thread.sleep(500) }
        }
        first.join()
        until("the stream") { d.asked("/v1/events").isNotEmpty() }
        assertEquals("50", d.asked("/v1/events").first().path.substringAfter("since=").substringBefore('&'))
    }

    // The network changes as the daemon reads a request: OkHttp sends it again on a new connection by itself.
    @Test fun aRequestSentAgainIsSignedAgainAndADecisionIsNotSentAgain() = runBlocking<Unit> {
        val lost = mutableSetOf("/v1/chats/s-1/messages", "/v1/approvals/ap-1")
        val d = daemon { if (lost.remove(it.path)) it.drop() else it.json(200, "{}") }
        pairedWith(d)
        // (Only a connection used before is tried again.)
        Api.get("/v1/me")
        Api.post("/v1/chats/s-1/messages", Wire.sendBody("Go on", "send", "c-1", emptyList()))
        val sent = d.asked("/v1/chats/s-1/messages")
        assertEquals(2, sent.size)
        assertEquals(2, sent.map { it.headers["x-hm-sig"] }.toSet().size)
        assertEquals(setOf("Bearer t-1"), d.got.map { it.headers["authorization"] }.toSet())
        // An approval's signature is taken once: the owner hears that the connection was lost, not "bad signature".
        val failed = runCatching { Api.post("/v1/approvals/ap-1", Wire.answerBody("once", null)) }.exceptionOrNull()
        assertTrue("$failed", failed is java.io.IOException)
        assertEquals(1, d.asked("/v1/approvals/ap-1").size)
    }

    // The daemon closes a connection nothing used for some seconds, which OkHttp does not see at once: a
    // decision, which is not sent again, must not go out on one.
    @Test fun aDecisionReachesADaemonThatClosedTheIdleConnection() = runBlocking<Unit> {
        val d = daemon { it.json(200, "{}") }
        pairedWith(d)
        Api.get("/v1/me")
        d.hangUp()
        Api.post("/v1/approvals/ap-1", Wire.answerBody("once", null))
        // Nor on the one the decision before it used.
        d.hangUp()
        Api.post("/v1/approvals/ap-2", Wire.answerBody("deny", null))
        assertEquals(listOf("/v1/approvals/ap-1", "/v1/approvals/ap-2"), d.asked("/v1/approvals/").map { it.path })
    }

    @Test fun aPairingOverAnotherLeavesNothingOfTheFirst() = runBlocking<Unit> {
        val a = daemon { if (it.path.startsWith("/v1/events")) it.stream(hello(50, "of-a")) else it.json(200, "{}") }
        var takes = false
        val b = daemon {
            when {
                it.path == "/v1/pair" -> if (takes) it.json(200, """{"token":"t-2","device_id":"d-2","server":{"name":"b"}}""") else it.json(403, """{"error":"invalid or expired code"}""")
                it.path.startsWith("/v1/events") -> it.stream(hello(3, "of-b"))
                else -> it.json(200, "{}")
            }
        }
        pairedWith(a)
        Hub.start()
        until("the first daemon's sessions") { Hub.chats.value.keys == setOf("of-a") }
        Unsent.put("of-a", "half a thought")
        // A code that is refused changes nothing.
        assertTrue(runCatching { Hub.pair(Wire.PairLink(b.base, "c", "b")) }.isFailure)
        assertEquals(setOf("of-a"), Hub.chats.value.keys)
        takes = true
        Hub.pair(Wire.PairLink(b.base, "c", "b"))
        assertEquals(emptySet<String>(), Hub.chats.value.keys)
        assertEquals("", Unsent.of("of-a"))
        Hub.start()
        until("the second daemon's sessions") { Hub.chats.value.keys == setOf("of-b") }
        assertEquals("0", b.asked("/v1/events").first().path.substringAfter("since=").substringBefore('&'))
    }

    @Test fun aPairingAgainWithTheSameDaemonKeepsWhatWasNotSent() = runBlocking<Unit> {
        val d = daemon { it.json(200, if (it.path == "/v1/pair") """{"token":"t-2","device_id":"d-2","server":{"name":"a"}}""" else "{}") }
        pairedWith(d)
        val file = Picked("k-1", "notes.txt", "text/plain", 5, Up.READY)
        try {
            Unsent.put("s-1", "half a thought")
            Attach.pending.value = mapOf("s-1" to listOf(file))
            Hub.pair(Wire.PairLink(d.base, "c", "a"))
            assertEquals("t-2", Prefs.token)
            assertEquals("half a thought", Unsent.of("s-1"))
            assertEquals(listOf(file), Attach.pending.value["s-1"])
        } finally { Attach.reset() }
    }

    // The clocks were apart for a moment, and the daemon knew the phone all the time.
    @Test fun aRefusedSignatureIsTriedAgainAndAnUnknownPhoneIsNot() {
        val refusals = ArrayDeque(listOf("bad signature"))
        val d = daemon {
            if (!it.path.startsWith("/v1/events")) it.json(200, "{}")
            else refusals.removeFirstOrNull()?.let { why -> it.json(401, """{"error":"$why"}""") } ?: it.stream(hello(9, "s-1"))
        }
        pairedWith(d)
        Hub.start()
        until("the stream after a refused signature") { Hub.conn.value == Conn.LIVE }
        assertEquals(2, d.asked("/v1/events").size)
        Hub.stop()
        refusals += "unauthorized"
        Hub.start()
        until("the end of the pairing") { Hub.conn.value == Conn.REVOKED }
    }
}
