package app.awic.remote;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import com.jcraft.jsch.Session;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * AWIC remote: a full-screen WebView over the bot's own web app. The app opens its own SSH tunnel
 * (phone 127.0.0.1:38080 -> VM localhost:3000) with a key it makes on first launch, so nothing else is needed.
 */
public class MainActivity extends Activity {
    private static final String CONNECT = "file:///android_asset/connect.html";
    private static final int PICK_FILE = 41;
    private static final int LOCAL_PORT = 38080;
    private static final long SLEEP_AFTER_MS = 5 * 60_000L; // drop the tunnel after 5 min in the background
    private static final long WATCH_MS = 4_000L;

    // the tunnel outlives the activity (singleTask; rotation does not recreate it)
    private static volatile Session session;
    private static volatile int localPort = -1;
    private static volatile Network connectedOn;

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler ui = new Handler(Looper.getMainLooper());
    private WebView web;
    private SharedPreferences prefs;
    private ValueCallback<Uri[]> pendingFiles;
    private ConnectivityManager.NetworkCallback netCb;
    private boolean started = false;
    private volatile boolean connecting = false;
    private volatile boolean onConnectPage = true;
    private boolean wantSetupPage = false; // opened from the dashboard's "Connection" row

    // what the connect page shows
    private String state = "connecting"; // connecting | ok | needkey | error | hostkey | setup
    private String message = "";

    private JSONObject defaults = new JSONObject();
    private volatile String publicKey = "";

    private static boolean isLocal(Uri u) {
        if (u == null) return false;
        if ("file".equals(u.getScheme())) return u.toString().startsWith("file:///android_asset/");
        String h = u.getHost();
        return "127.0.0.1".equals(h) || "localhost".equals(h);
    }

    // ---- settings (build defaults from assets/defaults.json, overridden in Advanced) ----

    private String host() { return prefs.getString("host", defaults.optString("host", "")).trim(); }
    private int sshPort() { return prefs.getInt("sshPort", defaults.optInt("port", 443)); }
    private String user() { return prefs.getString("user", defaults.optString("user", "ubuntu")); }
    private int remotePort() { return prefs.getInt("remotePort", defaults.optInt("remotePort", 3000)); }

    /** Server fingerprints this app accepts for the current host. Empty = trust the first one seen. */
    private Set<String> pins() {
        Set<String> out = new HashSet<>();
        String h = host();
        if (h.equals(defaults.optString("host")) && !prefs.getBoolean("skipBuiltPins:" + h, false)) {
            JSONArray a = defaults.optJSONArray("fingerprints");
            if (a != null) for (int i = 0; i < a.length(); i++) out.add(a.optString(i));
        }
        out.addAll(prefs.getStringSet("trust:" + h, new HashSet<>()));
        out.remove("");
        return out;
    }

    private void loadDefaults() {
        try (InputStream in = getAssets().open("defaults.json")) {
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            for (int n; (n = in.read(buf)) > 0; ) b.write(buf, 0, n);
            defaults = new JSONObject(b.toString("UTF-8"));
        } catch (Exception ignored) {
            defaults = new JSONObject(); // built without a server: the app asks for one
        }
    }

    // ---- this phone's key (private key never leaves the app's private storage) ----

    private File keyFile() { return new File(getFilesDir(), "id_ecdsa"); }
    private File pubFile() { return new File(getFilesDir(), "id_ecdsa.pub"); }

    private synchronized void ensureKey() throws Exception {
        if (keyFile().exists() && pubFile().exists()) {
            publicKey = new String(Files.readAllBytes(pubFile().toPath()), StandardCharsets.UTF_8).trim();
            return;
        }
        String model = (Build.MANUFACTURER + "-" + Build.MODEL).replaceAll("[^A-Za-z0-9._-]", "");
        String[] k = Tunnel.generateKey("awic-app-" + model.toLowerCase());
        try (FileOutputStream o = new FileOutputStream(keyFile())) { o.write(k[0].getBytes(StandardCharsets.UTF_8)); }
        try (FileOutputStream o = new FileOutputStream(pubFile())) { o.write(k[1].getBytes(StandardCharsets.UTF_8)); }
        publicKey = k[1];
    }

    // ---- lifecycle ----

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = getSharedPreferences("awic", MODE_PRIVATE);
        loadDefaults();

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#07080C"));
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#07080C"));
        root.addView(web, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);

        // keep content clear of the status / navigation bars and the keyboard (Android 15 draws edge to edge)
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            int top, bottom, left, right;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                top = bars.top; bottom = bars.bottom; left = bars.left; right = bars.right;
            } else {
                top = insets.getSystemWindowInsetTop(); bottom = insets.getSystemWindowInsetBottom();
                left = insets.getSystemWindowInsetLeft(); right = insets.getSystemWindowInsetRight();
            }
            v.setPadding(left, top, right, bottom);
            return insets;
        });

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setSupportZoom(false);
        s.setUserAgentString(s.getUserAgentString() + " AWICApp/1.2");
        CookieManager.getInstance().setAcceptCookie(true);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.addJavascriptInterface(new Bridge(), "AWICNative");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (isLocal(u)) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (ActivityNotFoundException ignored) { }
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (!req.isForMainFrame() || req.getUrl().toString().startsWith(CONNECT)) return;
                // the dashboard did not load: the tunnel is probably gone, so make a new one
                dropSession();
                showConnect("connecting", "");
                connect();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                onConnectPage = url.startsWith(CONNECT);
                if (onConnectPage) pushState();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingFiles != null) pendingFiles.onReceiveValue(null);
                pendingFiles = callback;
                try {
                    startActivityForResult(params.createIntent(), PICK_FILE);
                } catch (ActivityNotFoundException e) {
                    pendingFiles = null;
                    return false;
                }
                return true;
            }
        });

        // downloads (e.g. the chat summary .md): hand to DownloadManager with the login cookie
        web.setDownloadListener((url, userAgent, disposition, mime, length) -> {
            try {
                DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
                r.addRequestHeader("cookie", CookieManager.getInstance().getCookie(url));
                r.addRequestHeader("User-Agent", userAgent);
                String name = URLUtil.guessFileName(url, disposition, mime);
                r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
                r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                ((DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE)).enqueue(r);
                Toast.makeText(this, "Downloading " + name, Toast.LENGTH_SHORT).show();
            } catch (Exception e) {
                Toast.makeText(this, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
            }
        });

        // a new network (Wi-Fi <-> mobile data) kills the old connection: reconnect at once instead of waiting
        ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm != null) {
            netCb = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network n) {
                    ui.post(() -> {
                        if (session != null && connectedOn != null && !n.equals(connectedOn) && started) {
                            dropSession();
                            connect();
                        }
                    });
                }
            };
            try { cm.registerDefaultNetworkCallback(netCb); } catch (Exception ignored) { netCb = null; }
        }

        if (sessionAlive()) loadDashboard();
        else showConnect("connecting", "");
    }

    @Override
    protected void onStart() {
        super.onStart();
        started = true;
        ui.removeCallbacks(sleep);
        ui.removeCallbacks(watch);
        ui.postDelayed(watch, WATCH_MS);
        if (!wantSetupPage) connect();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override
    protected void onPause() {
        web.onPause();
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    protected void onStop() {
        started = false;
        ui.removeCallbacks(watch);
        ui.postDelayed(sleep, SLEEP_AFTER_MS);
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        ui.removeCallbacksAndMessages(null);
        if (netCb != null) {
            try { ((ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE)).unregisterNetworkCallback(netCb); } catch (Exception ignored) { }
        }
        if (isFinishing()) dropSession();
        io.shutdown();
        web.destroy();
        super.onDestroy();
    }

    /** Long in the background: close the tunnel (saves battery); it reopens when the app comes back. */
    private final Runnable sleep = () -> {
        if (!started) dropSession();
    };

    /** While the app is open: if the tunnel died quietly, make a new one. */
    private final Runnable watch = new Runnable() {
        @Override
        public void run() {
            if (!started) return;
            if (session != null && !session.isConnected() && !connecting) {
                session = null;
                connect();
            }
            ui.postDelayed(this, WATCH_MS);
        }
    };

    // ---- tunnel ----

    private static boolean sessionAlive() {
        Session s = session;
        return s != null && s.isConnected() && localPort > 0;
    }

    private static void dropSession() {
        Session s = session;
        session = null;
        connectedOn = null;
        if (s != null) new Thread(s::disconnect).start(); // disconnect can block on a dead socket
    }

    private void loadDashboard() {
        onConnectPage = false;
        web.loadUrl("http://127.0.0.1:" + localPort + "/");
    }

    /** Connects if needed; when done, opens (or keeps) the dashboard. Safe to call often. */
    private void connect() {
        if (connecting) return;
        if (sessionAlive()) {
            if (onConnectPage && !wantSetupPage) loadDashboard();
            return;
        }
        if (host().isEmpty()) {
            showConnect("setup", "");
            return;
        }
        connecting = true;
        if (onConnectPage) { state = "connecting"; message = ""; pushState(); }
        final String h = host(), u = user();
        final int p = sshPort(), rp = remotePort();
        final Set<String> pinned = pins();
        io.execute(() -> {
            try {
                ensureKey();
                String priv = new String(Files.readAllBytes(keyFile().toPath()), StandardCharsets.UTF_8);
                Tunnel.Result r = Tunnel.open(priv, publicKey, h, p, u, rp, LOCAL_PORT, pinned);
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                Network net = cm == null ? null : cm.getActiveNetwork();
                ui.post(() -> {
                    connecting = false;
                    if (pinned.isEmpty()) { // first connection to this server: remember who it is
                        Set<String> t = new HashSet<>(prefs.getStringSet("trust:" + h, new HashSet<>()));
                        t.add(r.hostFingerprint);
                        prefs.edit().putStringSet("trust:" + h, t).apply();
                    }
                    int old = localPort;
                    session = r.session;
                    localPort = r.localPort;
                    connectedOn = net;
                    prefs.edit().putString("lastFp", r.hostFingerprint).apply();
                    // same port as before and the dashboard is open: it carries on by itself
                    if (onConnectPage || old != r.localPort) {
                        if (!wantSetupPage) loadDashboard();
                        else { state = "ok"; message = ""; pushState(); }
                    }
                });
            } catch (Tunnel.Failure f) {
                ui.post(() -> {
                    connecting = false;
                    showConnect("auth".equals(f.kind) ? "needkey" : "hostkey".equals(f.kind) ? "hostkey" : "error", f.getMessage());
                });
            } catch (Exception e) {
                ui.post(() -> {
                    connecting = false;
                    showConnect("error", "Couldn't start: " + e.getMessage());
                });
            }
        });
    }

    private void showConnect(String st, String msg) {
        state = st;
        message = msg == null ? "" : msg;
        if (onConnectPage && web.getUrl() != null && web.getUrl().startsWith(CONNECT)) pushState();
        else {
            onConnectPage = true;
            web.loadUrl(CONNECT);
        }
    }

    private String stateJson() {
        JSONObject o = new JSONObject();
        try {
            if (publicKey.isEmpty()) {
                try { ensureKey(); } catch (Exception ignored) { }
            }
            o.put("state", state);
            o.put("message", message);
            o.put("host", host());
            o.put("port", sshPort());
            o.put("user", user());
            o.put("remotePort", remotePort());
            o.put("publicKey", publicKey);
            o.put("fingerprint", prefs.getString("lastFp", ""));
            o.put("builtHost", defaults.optString("host", ""));
            o.put("connected", sessionAlive());
            o.put("fromDashboard", wantSetupPage);
        } catch (Exception ignored) { }
        return o.toString();
    }

    private void pushState() {
        String js = "window.awicState && window.awicState(" + JSONObject.quote(stateJson()) + ")";
        web.evaluateJavascript(js, null);
    }

    // ---- back button, file picker ----

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (onConnectPage) {
            if (wantSetupPage && sessionAlive()) {
                wantSetupPage = false;
                loadDashboard();
            } else moveTaskToBack(true);
            return;
        }
        // the web app closes sheets / goes up a screen; at the root it answers "0" and the app goes to the background
        web.evaluateJavascript("(window.awicBack && window.awicBack()) ? '1' : '0'", value -> {
            if (!"\"1\"".equals(value)) moveTaskToBack(true);
        });
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request == PICK_FILE && pendingFiles != null) {
            pendingFiles.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            pendingFiles = null;
            return;
        }
        super.onActivityResult(request, result, data);
    }

    /** window.AWICNative in the page. Called off the UI thread. */
    private class Bridge {
        @JavascriptInterface
        public void haptic(int ms) {
            Vibrator v = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (v == null || !v.hasVibrator()) return;
            int d = Math.max(1, Math.min(ms, 60));
            v.vibrate(VibrationEffect.createOneShot(d, d < 15 ? 60 : VibrationEffect.DEFAULT_AMPLITUDE));
        }

        @JavascriptInterface
        public String getState() {
            return stateJson();
        }

        @JavascriptInterface
        public void connect() {
            ui.post(() -> {
                wantSetupPage = false;
                if (sessionAlive()) loadDashboard();
                else MainActivity.this.connect();
            });
        }

        /** Advanced: save the server details and reconnect. */
        @JavascriptInterface
        public String saveConfig(String host, int port, String user, int remotePort) {
            String h = host == null ? "" : host.trim();
            if (!h.matches("[A-Za-z0-9.:\\-]{1,253}")) return "Enter a server address like 203.0.113.7 or my.server.com";
            if (port < 1 || port > 65535 || remotePort < 1 || remotePort > 65535) return "Ports go from 1 to 65535";
            String u = user == null ? "" : user.trim();
            if (!u.matches("[a-z_][a-z0-9_.-]{0,31}")) return "Enter a username like ubuntu";
            prefs.edit().putString("host", h).putInt("sshPort", port).putString("user", u).putInt("remotePort", remotePort).apply();
            ui.post(() -> {
                wantSetupPage = false;
                dropSession();
                showConnect("connecting", "");
                MainActivity.this.connect();
            });
            return "";
        }

        /** Forget which server this phone trusts (after the VM was rebuilt). */
        @JavascriptInterface
        public void resetTrust() {
            String h = host();
            prefs.edit().remove("trust:" + h).putBoolean("skipBuiltPins:" + h, true).apply();
            ui.post(() -> {
                dropSession();
                showConnect("connecting", "");
                MainActivity.this.connect();
            });
        }

        @JavascriptInterface
        public void shareKey() {
            ui.post(() -> {
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("text/plain");
                send.putExtra(Intent.EXTRA_SUBJECT, "AWIC phone key");
                send.putExtra(Intent.EXTRA_TEXT, publicKey);
                startActivity(Intent.createChooser(send, "Send this phone's key"));
            });
        }

        @JavascriptInterface
        public void copyKey() {
            ui.post(() -> {
                ClipboardManager cb = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cb != null) cb.setPrimaryClip(ClipData.newPlainText("AWIC phone key", publicKey));
                if (Build.VERSION.SDK_INT < 33) Toast.makeText(MainActivity.this, "Key copied", Toast.LENGTH_SHORT).show();
            });
        }

        /** From the dashboard (Settings → Phone connection): show the connection page. */
        @JavascriptInterface
        public void openConnection() {
            ui.post(() -> {
                wantSetupPage = true;
                state = sessionAlive() ? "ok" : "connecting";
                message = "";
                onConnectPage = true;
                web.loadUrl(CONNECT);
            });
        }

        @JavascriptInterface
        public void back() {
            ui.post(MainActivity.this::onBackPressed);
        }
    }
}
