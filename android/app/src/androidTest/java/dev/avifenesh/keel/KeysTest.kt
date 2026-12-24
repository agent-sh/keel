package dev.avifenesh.keel

import android.app.KeyguardManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.security.KeyPairGenerator

// A phone paired with no screen lock, given one since and paired again, as Settings advises: its approvals
// need the lock from then on. Runs on a phone or an emulator that has a screen lock.
class KeysTest {
    private val ctx = InstrumentationRegistry.getInstrumentation().targetContext
    private var takes = false
    private val daemon = Daemon { if (takes) it.json(200, """{"token":"t-2","device_id":"d-2","server":{"name":"b"}}""") else it.json(403, """{"error":"invalid or expired code"}""") }

    @Before fun pairedWithNoLock() {
        assumeTrue(ctx.getSystemService(KeyguardManager::class.java).isDeviceSecure)
        Prefs.init(ctx); Prefs.clear(); Keys.reset()
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").run {
            initialize(KeyGenParameterSpec.Builder(Keys.APR, KeyProperties.PURPOSE_SIGN).setDigests(KeyProperties.DIGEST_SHA256).build())
            generateKeyPair()
        }
        Prefs.noLock = true
    }
    @After fun clear() { Prefs.clear(); Keys.reset(); daemon.close() }

    private fun pair() = runBlocking { runCatching { Api.pair(Wire.PairLink(daemon.base, "c", "b")) } }
    private fun asked() = JSONObject(daemon.got.last().body)

    @Test fun pairingAgainOnceThePhoneHasALockUsesAKeyThatNeedsIt() {
        val old = Keys.pub(Keys.APR)
        // The daemon refuses the code: the pairing there is, and its key, stay as they were.
        assertTrue(pair().isFailure)
        assertEquals(old, Keys.pub(Prefs.aprKey))
        assertTrue(Prefs.noLock)
        takes = true
        assertTrue(pair().isSuccess)
        assertTrue(asked().getBoolean("lock"))
        assertNotEquals(old, asked().getString("apub"))
        assertEquals(asked().getString("apub"), Keys.pub(Prefs.aprKey))
        assertFalse(Prefs.noLock)
        // Paired once more, the key stays.
        val now = Prefs.aprKey
        assertTrue(pair().isSuccess)
        assertEquals(now, Prefs.aprKey)
        assertEquals(asked().getString("apub"), Keys.pub(now))
    }
}
