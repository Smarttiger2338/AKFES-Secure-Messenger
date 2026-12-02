package io.github.smarttiger2338.akfes.messenger

import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.doOnAttach

class MainActivity : TauriActivity() {
  private var webBackCallback: OnBackPressedCallback? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    val bars = SystemBarStyle.dark(0xff121c29.toInt())
    enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
    super.onCreate(savedInstanceState)
    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)

    // Wry installs a match-parent WebView in this frame. Insets belong on
    // its parent so the HTML viewport and touch targets share the visible bounds.
    val content = requireNotNull(findViewById<View>(android.R.id.content))
    ViewCompat.setOnApplyWindowInsetsListener(content) { frame, insets ->
      val safe = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      frame.setPadding(safe.left, safe.top, safe.right, safe.bottom)
      WindowInsetsCompat.CONSUMED
    }
    content.doOnAttach { ViewCompat.requestApplyInsets(it) }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    installWebBackHandler(webView)
  }

  private fun installWebBackHandler(webView: WebView) {
    webBackCallback?.remove()
    val callback = object : OnBackPressedCallback(true) {
      private var dispatching = false

      override fun handleOnBackPressed() {
        if (dispatching) return
        val url = webView.url?.let(Uri::parse)
        if (url == null || url.scheme != "https" || url.host != "tauri.localhost" ||
            (url.port != -1 && url.port != 443) || url.userInfo != null
        ) {
          useDefaultBack()
          return
        }

        dispatching = true
        // Verify the origin again inside the WebView in case it navigates before dispatch.
        webView.evaluateJavascript(ANDROID_BACK_SCRIPT) { consumed ->
          dispatching = false
          if (isEnabled && consumed != "true") useDefaultBack()
        }
      }

      private fun useDefaultBack() {
        if (isFinishing || isDestroyed) return
        isEnabled = false
        try {
          onBackPressedDispatcher.onBackPressed()
        } finally {
          isEnabled = true
        }
      }
    }
    webBackCallback = callback
    onBackPressedDispatcher.addCallback(this, callback)
  }

  private companion object {
    const val ANDROID_BACK_SCRIPT = "window.location.origin === 'https://tauri.localhost' && " +
      "!window.dispatchEvent(new Event('akfes:android-back', {cancelable:true}))"
  }
}
