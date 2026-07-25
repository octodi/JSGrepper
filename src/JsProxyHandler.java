import burp.api.montoya.MontoyaApi;
import burp.api.montoya.proxy.http.ProxyResponseHandler;
import burp.api.montoya.proxy.http.InterceptedResponse;
import burp.api.montoya.proxy.http.ProxyResponseReceivedAction;
import burp.api.montoya.proxy.http.ProxyResponseToBeSentAction;
import burp.api.montoya.http.message.HttpHeader;

import io.beautifier.javascript.JavaScriptBeautifier;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

/**
 * Hooks into Burp's Proxy HTTP history stream.
 * Detects JavaScript responses, beautifies them, and writes them to disk.
 */
public class JsProxyHandler implements ProxyResponseHandler {

    private final MontoyaApi api;
    private final JsSaverTab tab;
    private final JsServerSender serverSender;

    /**
     * Dedup for the local save directory only: host + path combinations already
     * written to disk this session.
     *
     * The server deliberately does not use this gate. It deduplicates on a hash
     * of the body, which is strictly better — a cache-busted URL that serves
     * changed code still gets analysed, and one bundle shared across hosts is
     * analysed once rather than once per host.
     */
    private final Set<String> savedKeys = Collections.synchronizedSet(new HashSet<>());

    /**
     * The host of the top-level page the user most recently navigated to.
     * Detected via Sec-Fetch-Mode: navigate on any proxied request.
     * All JS files captured while this is set are filed under this host,
     * so third-party scripts (CDNs, iframes, reCAPTCHA, etc.) land in the
     * same folder as the page that triggered them.
     */
    private volatile String currentNavHost = null;

    public JsProxyHandler(MontoyaApi api, JsSaverTab tab) {
        this.api          = api;
        this.tab          = tab;
        this.serverSender = new JsServerSender(tab);
        tab.attachSender(this.serverSender);
    }

    // ── ProxyResponseHandler ──────────────────────────────────────────────────

    @Override
    public ProxyResponseReceivedAction handleResponseReceived(InterceptedResponse interceptedResponse) {
        try {
            // Track the current page context from every proxied response
            // (must happen before the early-return checks)
            updateNavContext(interceptedResponse);

            if (!tab.isEnabled()) return ProxyResponseReceivedAction.continueWith(interceptedResponse);
            if (!isJavaScript(interceptedResponse)) return ProxyResponseReceivedAction.continueWith(interceptedResponse);

            String host = interceptedResponse.initiatingRequest().httpService().host();
            String rawPath = interceptedResponse.initiatingRequest().path();
            String path = stripQuery(rawPath);

            String protocol  = interceptedResponse.initiatingRequest().httpService().secure() ? "https" : "http";
            String sourceUrl = protocol + "://" + host + rawPath;
            String body      = bodyAsString(interceptedResponse);

            // Primary: use the top-level page the user navigated to.
            // Fallback: Origin > Referer > serving host (handles direct script loads
            // before any navigation is detected).
            String loadedByHost = (currentNavHost != null)
                ? currentNavHost
                : determineOriginatingHost(interceptedResponse);

            // Send the raw body to the analysis server. It beautifies and writes
            // the canonical copy itself, so that the line numbers in its findings
            // address the file VS Code actually opens.
            serverSender.send(host, loadedByHost, path, sourceUrl, body);

            // The local save directory is an independent convenience copy.
            saveLocally(host, loadedByHost, path, rawPath, sourceUrl, body);

        } catch (Exception e) {
            tab.log("[ERROR] " + e.getClass().getSimpleName() + ": " + e.getMessage());
        }

        return ProxyResponseReceivedAction.continueWith(interceptedResponse);
    }

    @Override
    public ProxyResponseToBeSentAction handleResponseToBeSent(InterceptedResponse interceptedResponse) {
        return ProxyResponseToBeSentAction.continueWith(interceptedResponse);
    }

    // ── helpers ───────────────────────────────────────────────────────────────

    /**
     * Writes a beautified copy under the user's chosen save directory. This is
     * separate from what the server stores and keeps the plain grep-a-folder
     * workflow working whether or not the server is running.
     */
    private void saveLocally(String host, String loadedByHost, String path,
                             String rawPath, String sourceUrl, String body) throws IOException {
        String saveDir = tab.getSaveDir();
        if (saveDir == null || saveDir.isBlank()) return;

        String dedupKey = host + "|" + path;
        if (!savedKeys.add(dedupKey)) return;

        Path dir = Paths.get(saveDir, sanitizeHost(loadedByHost));
        Files.createDirectories(dir);
        Path file = uniquePath(dir.resolve(toSafeFilename(path)));

        String header = "// ==================================================\n" +
                        "// Source  : " + sourceUrl + "\n" +
                        "// Page    : " + loadedByHost + "\n" +
                        "// Captured: " + java.time.Instant.now() + "\n" +
                        "// ==================================================\n\n";

        Files.writeString(file, header + new JavaScriptBeautifier(body).beautify(),
                          StandardCharsets.UTF_8);
        tab.incrementSaved();
        tab.log("[SAVED] " + host + rawPath + "\n        → " + file);
    }

    private boolean isJavaScript(InterceptedResponse resp) {
        for (HttpHeader h : resp.headers()) {
            if ("Content-Type".equalsIgnoreCase(h.name()) &&
                h.value().toLowerCase().contains("javascript")) {
                return true;
            }
        }
        // Fallback: URL ends in .js (ignore query string)
        String path = stripQuery(resp.initiatingRequest().path()).toLowerCase();
        return path.endsWith(".js");
    }

    private static String stripQuery(String path) {
        int q = path.indexOf('?');
        return q >= 0 ? path.substring(0, q) : path;
    }

    private static String toSafeFilename(String path) {
        // Extract last path segment
        int slash = path.lastIndexOf('/');
        String name = (slash >= 0 && slash < path.length() - 1)
            ? path.substring(slash + 1)
            : "index";
        if (name.isBlank()) name = "index";
        // Sanitise characters
        name = name.replaceAll("[^a-zA-Z0-9._-]", "_");
        // Ensure .js suffix
        if (!name.endsWith(".js")) name = name + ".js";
        return name;
    }

    private static String sanitizeHost(String host) {
        return host.replaceAll("[^a-zA-Z0-9._-]", "_");
    }

    /**
     * Detects top-level page navigations via the Sec-Fetch-Mode: navigate header
     * and updates currentNavHost accordingly.
     *
     * Browsers send Sec-Fetch-Mode: navigate exclusively for real user-initiated
     * navigations (address bar, link click, history back/forward). It is NOT sent
     * by subresource loads (scripts, iframes, fetch, XHR), so it reliably
     * pinpoints the page the user actually browsed to.
     */
    private void updateNavContext(InterceptedResponse resp) {
        burp.api.montoya.http.message.requests.HttpRequest req = resp.initiatingRequest();
        if (req.hasHeader("Sec-Fetch-Mode")
                && "navigate".equalsIgnoreCase(req.headerValue("Sec-Fetch-Mode"))) {
            String host = req.httpService().host();
            if (host != null && !host.isBlank() && !host.equals(currentNavHost)) {
                currentNavHost = host;
                tab.log("[NAV] Active page context → " + currentNavHost);
            }
        }
    }

    /**
     * Fallback: determines originating host from Origin or Referer headers.
     * Used when no navigation context has been established yet.
     */
    private static String determineOriginatingHost(InterceptedResponse resp) {
        burp.api.montoya.http.message.requests.HttpRequest req = resp.initiatingRequest();
        
        // Try Origin header first
        if (req.hasHeader("Origin")) {
            String origin = req.headerValue("Origin");
            if (origin != null && !origin.isBlank()) return extractHostFromUrl(origin);
        }
        
        // Fallback to Referer
        if (req.hasHeader("Referer")) {
            String referer = req.headerValue("Referer");
            if (referer != null && !referer.isBlank()) return extractHostFromUrl(referer);
        }
        
        // Fallback: the site itself
        return req.httpService().host();
    }

    private static String extractHostFromUrl(String url) {
        // e.g. "https://mail.google.com/mail/u/0/" -> "mail.google.com"
        try {
            int start = url.indexOf("://");
            if (start != -1) url = url.substring(start + 3);
            int end = url.indexOf('/');
            if (end != -1) url = url.substring(0, end);
            int colon = url.indexOf(':');
            if (colon != -1) url = url.substring(0, colon); // strip port
            return url;
        } catch (Exception e) {
            return url; // fallback
        }
    }

    /** If <path> already exists, append _1, _2, … until a free name is found. */
    private static Path uniquePath(Path p) {
        if (!Files.exists(p)) return p;
        String name = p.getFileName().toString();
        String base = name.endsWith(".js") ? name.substring(0, name.length() - 3) : name;
        Path parent = p.getParent();
        int n = 1;
        Path candidate;
        do {
            candidate = parent.resolve(base + "_" + n + ".js");
            n++;
        } while (Files.exists(candidate));
        return candidate;
    }

    private static String bodyAsString(InterceptedResponse resp) {
        try {
            return resp.bodyToString();
        } catch (Exception e) {
            // Fallback using raw bytes
            return new String(resp.body().getBytes(), StandardCharsets.UTF_8);
        }
    }
}
