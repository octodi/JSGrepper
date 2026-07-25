import org.json.JSONObject;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Sends captured JavaScript to the JS Grepper analysis server.
 *
 * The server receives the <em>raw</em> body, not the beautified copy written to
 * the local save directory. Findings carry line and column numbers, and those
 * must address the file the server itself writes — so the server has to own
 * formatting. Sending pre-beautified text would leave every jump-to-line
 * pointing at the wrong place.
 *
 * All sends are fire-and-forget so the proxy thread is never blocked.
 */
public class JsServerSender {

    private static final String INGEST_PATH = "/api/v1/scripts";
    private static final String HEALTH_PATH = "/api/v1/health";

    private final JsSaverTab tab;
    private final HttpClient client;

    /** Keeps a dead server from filling the activity log with identical errors. */
    private final AtomicBoolean reachable = new AtomicBoolean(true);

    public JsServerSender(JsSaverTab tab) {
        this.tab = tab;
        this.client = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(2))
            .build();
    }

    /**
     * Asynchronously POST a captured script to the server.
     *
     * @param host      host the script was served from (e.g. "cdn.example.com")
     * @param pageHost  host of the top-level page that caused the load
     * @param path      URL path stripped of its query string
     * @param url       full original URL
     * @param rawBody   unmodified response body
     */
    public void send(String host, String pageHost, String path, String url, String rawBody) {
        if (!tab.isServerEnabled()) return;

        String json;
        try {
            JSONObject obj = new JSONObject();
            obj.put("host",      host);
            obj.put("pageHost",  pageHost);
            obj.put("path",      path);
            obj.put("url",       url);
            obj.put("timestamp", System.currentTimeMillis());
            obj.put("content",   rawBody);
            json = obj.toString();
        } catch (Exception e) {
            tab.log("[SERVER] JSON build failed: " + e.getMessage());
            return;
        }

        HttpRequest req;
        try {
            req = HttpRequest.newBuilder()
                .uri(URI.create(tab.getServerUrl() + INGEST_PATH))
                .timeout(Duration.ofSeconds(30))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(json))
                .build();
        } catch (Exception e) {
            tab.log("[SERVER] Bad server URL: " + tab.getServerUrl());
            return;
        }

        client.sendAsync(req, HttpResponse.BodyHandlers.ofString())
              .thenAccept(resp -> {
                  if (resp.statusCode() == 200 || resp.statusCode() == 201) {
                      if (reachable.compareAndSet(false, true)) {
                          tab.log("[SERVER] Connection restored.");
                      }
                      tab.incrementSent();
                  } else {
                      tab.log("[SERVER] HTTP " + resp.statusCode() + " — " + truncate(resp.body()));
                  }
              })
              .exceptionally(ex -> {
                  if (reachable.compareAndSet(true, false)) {
                      tab.log("[SERVER] Cannot reach " + tab.getServerUrl()
                              + " — is jsgrepper-server running? (" + ex.getMessage() + ")");
                  }
                  return null;
              });
    }

    /** Probes the server and reports the result to the tab's status indicator. */
    public void checkHealth() {
        HttpRequest req;
        try {
            req = HttpRequest.newBuilder()
                .uri(URI.create(tab.getServerUrl() + HEALTH_PATH))
                .timeout(Duration.ofSeconds(3))
                .GET()
                .build();
        } catch (Exception e) {
            tab.setServerStatus(false, "bad URL");
            return;
        }

        client.sendAsync(req, HttpResponse.BodyHandlers.ofString())
              .thenAccept(resp -> tab.setServerStatus(
                  resp.statusCode() == 200,
                  resp.statusCode() == 200 ? "connected" : "HTTP " + resp.statusCode()))
              .exceptionally(ex -> {
                  tab.setServerStatus(false, "unreachable");
                  return null;
              });
    }

    private static String truncate(String s) {
        if (s == null) return "";
        return s.length() > 200 ? s.substring(0, 200) + "…" : s;
    }
}
