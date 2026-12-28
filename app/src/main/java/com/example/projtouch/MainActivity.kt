package com.example.projtouch

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import kotlin.math.abs

class MainActivity : AppCompatActivity() {

    private lateinit var statusText: TextView
    private var webSocket: WebSocket? = null
    private val client = OkHttpClient()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var activeRoomCode: String? = null
    private var autoHomePending = false
    private var lastAutoHomeMs = 0L

    private var manualClose = false
    private var reconnectAttempt = 0
    private var reconnectRunnable: Runnable? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 96, 48, 48)
        }

        statusText = TextView(this).apply {
            text = "Waiting for pairing code…"
            textSize = 18f
        }

        val enableBtn = Button(this).apply {
            text = "Enable Accessibility Service"
            setOnClickListener {
                startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            }
        }

        val homeBtn = Button(this).apply {
            text = "Go to Home Screen"
            setOnClickListener {
                goToHomeScreen()
            }
        }

        layout.addView(statusText)
        layout.addView(enableBtn)
        layout.addView(homeBtn)
        setContentView(layout)

        handleIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        activeRoomCode?.let { refreshStatusText(it) }
        maybeAutoGoHome()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
        maybeAutoGoHome()
    }

    private fun handleIntent(intent: Intent?) {
        val code = intent?.data?.getQueryParameter("code")?.uppercase()
        if (!code.isNullOrBlank()) {
            activeRoomCode = code
            autoHomePending = true
            connectToRoom(code)
        }
    }

    private fun maybeAutoGoHome() {
        if (!autoHomePending) return
        if (ProjTouchAccessibilityService.instance == null) return

        val now = System.currentTimeMillis()
        if (now - lastAutoHomeMs < 1500L) {
            autoHomePending = false
            return
        }

        autoHomePending = false
        lastAutoHomeMs = now
        mainHandler.postDelayed({ goToHomeScreen() }, 250L)
    }

    private fun goToHomeScreen() {
        val home = Intent(Intent.ACTION_MAIN).apply {
            addCategory(Intent.CATEGORY_HOME)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }
        startActivity(home)
    }

    private fun refreshStatusText(code: String) {
        val active = ProjTouchAccessibilityService.instance != null
        statusText.text = if (active) {
            "Connected to Room $code\nReady! You can press Go to Home Screen."
        } else {
            "Connected to Room $code\nTap 'Enable Accessibility Service' first."
        }
    }

    private fun scheduleReconnect(code: String) {
        if (manualClose || isFinishing || isDestroyed) return
        reconnectRunnable?.let { mainHandler.removeCallbacks(it) }

        val delayMs = (1500L * (1L shl reconnectAttempt.coerceAtMost(3))).coerceAtMost(15000L)
        reconnectAttempt++

        val runnable = Runnable {
            if (!manualClose && !isFinishing && !isDestroyed && activeRoomCode == code) {
                connectToRoom(code, isReconnect = true)
            }
        }
        reconnectRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    private fun connectToRoom(code: String, isReconnect: Boolean = false) {
        reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
        manualClose = true
        webSocket?.close(1000, "Reconnecting")
        manualClose = false

        if (!isReconnect) {
            reconnectAttempt = 0
        }
        statusText.text = if (isReconnect) {
            "Reconnecting to Room $code…"
        } else {
            "Connecting to Room $code…"
        }

        val request = Request.Builder()
            .url("wss://projtouch.onrender.com")
            .build()

        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                reconnectAttempt = 0
                val joinMsg = JSONObject()
                    .put("type", "join")
                    .put("code", code)
                    .put("role", "tablet")
                ws.send(joinMsg.toString())

                runOnUiThread {
                    refreshStatusText(code)
                    maybeAutoGoHome()
                }
            }

            override fun onMessage(ws: WebSocket, text: String) {
                val msg = try {
                    JSONObject(text)
                } catch (_: Exception) {
                    return
                }
                if (msg.optString("type") != "pointer") return

                val service = ProjTouchAccessibilityService.instance ?: return
                val x = msg.optDouble("x", Double.NaN)
                val y = msg.optDouble("y", Double.NaN)
                if (x.isNaN() || y.isNaN()) {
                    service.updateCursor(null, null)
                    return
                }

                val xf = x.toFloat()
                val yf = y.toFloat()
                val clickEvent = msg.optBoolean("clickEvent", false)
                val scrollDeltaY = msg.optDouble("scrollDeltaY", 0.0).toFloat()

                service.updateCursor(xf, yf, clicking = clickEvent)

                if (clickEvent) {
                    service.tapNormalized(xf, yf)
                } else if (abs(scrollDeltaY) > 0.002f) {
                    service.scrollNormalized(xf, yf, scrollDeltaY)
                }
            }

            override fun onClosed(ws: WebSocket, codeStatus: Int, reason: String) {
                if (manualClose) return
                runOnUiThread {
                    statusText.text = "Disconnected ($codeStatus). Reconnecting…"
                    scheduleReconnect(code)
                }
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                if (manualClose) return
                runOnUiThread {
                    statusText.text = "Connection error: ${t.message ?: "aborted"}\nReconnecting…"
                    scheduleReconnect(code)
                }
            }
        })
    }

    override fun onDestroy() {
        super.onDestroy()
        manualClose = true
        reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
        mainHandler.removeCallbacksAndMessages(null)
        webSocket?.close(1000, "Closing")
    }
}