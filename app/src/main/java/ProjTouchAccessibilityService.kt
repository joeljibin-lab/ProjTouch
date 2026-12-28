package com.example.projtouch

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Color
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.widget.ImageView

class ProjTouchAccessibilityService : AccessibilityService() {

    private var windowManager: WindowManager? = null
    private var cursorView: ImageView? = null
    private var cursorParams: WindowManager.LayoutParams? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private var resetClickRunnable: Runnable? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        setupCursorOverlay()
    }

    private fun setupCursorOverlay() {
        if (cursorView != null) return
        val wm = getSystemService(WINDOW_SERVICE) as WindowManager
        windowManager = wm

        val params = WindowManager.LayoutParams(
            dp(34),
            dp(34),
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                    WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                    WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = 0
            y = 0
        }

        val arrow = ImageView(this).apply {
            setImageResource(android.R.drawable.arrow_down_float)
            rotation = 135f
            setColorFilter(Color.parseColor("#38BDF8"))
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#D90F1217"))
            }
            setPadding(dp(5), dp(5), dp(5), dp(5))
            visibility = View.GONE
        }

        try {
            wm.addView(arrow, params)
            cursorView = arrow
            cursorParams = params
        } catch (_: Exception) {
            // Gestures still work even if overlay attachment is restricted
        }
    }

    fun updateCursor(nx: Float?, ny: Float?, clicking: Boolean = false) {
        mainHandler.post {
            val view = cursorView ?: return@post
            val params = cursorParams ?: return@post
            val wm = windowManager ?: return@post

            if (nx == null || ny == null) {
                view.visibility = View.GONE
                return@post
            }

            val metrics = resources.displayMetrics
            params.x = (nx.coerceIn(0f, 1f) * metrics.widthPixels).toInt()
            params.y = (ny.coerceIn(0f, 1f) * metrics.heightPixels).toInt()
            view.setColorFilter(Color.parseColor(if (clicking) "#22C55E" else "#38BDF8"))
            view.scaleX = if (clicking) 0.85f else 1.0f
            view.scaleY = if (clicking) 0.85f else 1.0f
            view.visibility = View.VISIBLE

            try {
                wm.updateViewLayout(view, params)
            } catch (_: Exception) {
            }
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit

    override fun onDestroy() {
        super.onDestroy()
        resetClickRunnable?.let { mainHandler.removeCallbacks(it) }
        cursorView?.let {
            try {
                windowManager?.removeView(it)
            } catch (_: Exception) {
            }
        }
        cursorView = null
        cursorParams = null
        windowManager = null
        if (instance == this) instance = null
    }

    fun tapNormalized(nx: Float, ny: Float) {
        val clampedX = nx.coerceIn(0f, 1f)
        val clampedY = ny.coerceIn(0f, 1f)

        updateCursor(clampedX, clampedY, clicking = true)
        resetClickRunnable?.let { mainHandler.removeCallbacks(it) }
        resetClickRunnable = Runnable { updateCursor(clampedX, clampedY, clicking = false) }
        mainHandler.postDelayed(resetClickRunnable!!, 250L)

        val metrics = resources.displayMetrics
        val x = clampedX * metrics.widthPixels
        val y = clampedY * metrics.heightPixels

        val path = Path().apply { moveTo(x, y) }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, 40L))
            .build()
        dispatchGesture(gesture, null, null)
    }

    fun scrollNormalized(nx: Float, ny: Float, deltaY: Float) {
        val startX = nx.coerceIn(0f, 1f) * resources.displayMetrics.widthPixels
        val startY = ny.coerceIn(0f, 1f) * resources.displayMetrics.heightPixels
        val height = resources.displayMetrics.heightPixels.toFloat()
        val endY = (startY + deltaY * height * 1.8f).coerceIn(10f, height - 10f)

        updateCursor(nx, ny, clicking = false)

        val path = Path().apply {
            moveTo(startX, startY)
            lineTo(startX, endY)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, 120L))
            .build()
        dispatchGesture(gesture, null, null)
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        @Volatile
        var instance: ProjTouchAccessibilityService? = null
    }
}