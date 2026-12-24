package dev.avifenesh.keel

import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/** One request as the test's daemon read it, and the ways to answer it. */
class Got(val path: String, val headers: Map<String, String>, val body: String, private val socket: Socket) {
    fun json(code: Int, body: String) = write("HTTP/1.1 $code X\r\nContent-Type: application/json\r\nContent-Length: ${body.toByteArray().size}\r\n\r\n$body")
    /** An event stream that says these frames, then stays open until the app or the test ends it. */
    fun stream(vararg frames: JSONObject) {
        write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n" + frames.joinToString("") { "data: $it\n\n" })
        runCatching { socket.getInputStream().read() }
        socket.close()
    }
    /** The connection is reset before an answer. */
    fun drop() { socket.setSoLinger(true, 0); socket.close() }
    private fun write(s: String) = socket.getOutputStream().run { write(s.toByteArray()); flush() }
}

/** A daemon on this phone's own loopback, for the tests of the connection: what it was asked, answered by `answer`. */
class Daemon(private val answer: (Got) -> Unit) {
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val open = CopyOnWriteArrayList<Socket>()
    val got = CopyOnWriteArrayList<Got>()
    val base = "http://127.0.0.1:${server.localPort}"
    fun asked(path: String) = got.filter { it.path.startsWith(path) }

    init {
        thread(isDaemon = true) {
            while (!server.isClosed) { val s = runCatching { server.accept() }.getOrNull() ?: break; open += s; thread(isDaemon = true) { runCatching { serve(s) } } }
        }
    }

    private fun serve(s: Socket) {
        val input = s.getInputStream().buffered()
        while (!s.isClosed) {
            val path = line(input)?.split(' ')?.getOrNull(1) ?: return
            val headers = generateSequence { line(input)?.takeIf { it.isNotEmpty() } }.associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
            val body = ByteArray(headers["content-length"]?.toInt() ?: 0).also { java.io.DataInputStream(input).readFully(it) }
            Got(path, headers, String(body), s).also { got += it }.let(answer)
        }
    }
    private fun line(i: InputStream): String? {
        val b = StringBuilder()
        while (true) when (val c = i.read()) { -1 -> return null; '\n'.code -> return b.toString().trimEnd('\r'); else -> b.append(c.toChar()) }
    }

    /** Closes the connections made so far, as the daemon does with idle ones; new ones are still taken. */
    fun hangUp() = open.forEach { runCatching { it.close() } }
    fun close() { server.close(); hangUp() }

    companion object {
        /** The stream's first frame: level at `seq`, with one session. */
        fun hello(seq: Long, chat: String): JSONObject = JSONObject().put("type", "hello").put("seq", seq).put("cursor", seq).put("sync", sync(seq, chat))
        fun sync(seq: Long, chat: String): JSONObject = JSONObject().put("seq", seq).put("complete", true)
            .put("chats", JSONArray().put(JSONObject().put("id", chat).put("title", chat).put("updated", 1.0))).put("messages", JSONArray()).put("approvals", JSONArray()).put("working", JSONArray())
        /** Waits for what another thread does, up to five seconds. */
        fun until(what: String, ok: () -> Boolean) {
            val end = System.currentTimeMillis() + 5_000
            while (!ok()) { if (System.currentTimeMillis() > end) throw AssertionError("not in time: $what"); Thread.sleep(20) }
        }
    }
}
