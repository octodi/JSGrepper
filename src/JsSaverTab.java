import javax.swing.*;
import javax.swing.border.*;
import java.awt.*;
import java.io.File;
import java.io.IOException;
import java.time.LocalTime;
import java.time.format.DateTimeFormatter;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * JS Saver configuration + activity-log tab.
 * Extends JPanel so it can be passed directly to
 *   api.userInterface().registerSuiteTab("JS Saver", tab).
 */
public class JsSaverTab extends JPanel {

    // ── palette ───────────────────────────────────────────────────────────────
    private static final Color BG_DARK  = new Color(30,  32,  36);
    private static final Color BG_CARD  = new Color(40,  42,  48);
    private static final Color BG_INPUT = new Color(50,  52,  60);
    private static final Color BG_LOG   = new Color(20,  22,  26);
    private static final Color FG_GREEN = new Color(80, 210, 120);
    private static final Color FG_MUTED = new Color(160, 162, 170);
    private static final Color ACCENT   = new Color(88, 140, 255);
    private static final Color BTN_GREY = new Color(65,  68,  78);

    private static final DateTimeFormatter T = DateTimeFormatter.ofPattern("HH:mm:ss");

    // ── component refs used by public API ─────────────────────────────────────
    private final JTextField    dirField;
    private final JToggleButton enableBtn;
    private final JTextArea     logArea;
    private final JLabel        statsLabel;
    private final AtomicInteger savedCount = new AtomicInteger(0);
    private final AtomicInteger sentCount  = new AtomicInteger(0);

    // Analysis server integration
    private final JToggleButton serverBtn;
    private final JTextField    serverUrlField;
    private final JLabel        serverStatusLabel;

    /** Set once the proxy handler is constructed; used for health probes. */
    private volatile JsServerSender sender;

    // ── constructor ───────────────────────────────────────────────────────────
    public JsSaverTab() {
        setLayout(new BorderLayout(0, 10));
        setBackground(BG_DARK);
        setBorder(new EmptyBorder(16, 18, 16, 18));

        // ── header ────────────────────────────────────────────────────────────
        JLabel title = new JLabel("⚡ JS Saver");
        title.setFont(new Font("Segoe UI", Font.BOLD, 22));
        title.setForeground(FG_GREEN);

        JLabel sub = new JLabel("  Intercepts Proxy traffic and saves beautified JavaScript files to disk");
        sub.setFont(new Font("Segoe UI", Font.PLAIN, 12));
        sub.setForeground(FG_MUTED);

        JPanel header = new JPanel(new FlowLayout(FlowLayout.LEFT, 0, 0));
        header.setBackground(BG_DARK);
        header.add(title);
        header.add(sub);

        // ── config card ───────────────────────────────────────────────────────
        JPanel card = new JPanel(new GridBagLayout());
        card.setBackground(BG_CARD);
        card.setBorder(BorderFactory.createCompoundBorder(
            new LineBorder(new Color(60, 65, 75), 1, true),
            new EmptyBorder(12, 14, 12, 14)));

        GridBagConstraints g = new GridBagConstraints();
        g.insets = new Insets(5, 6, 5, 6);
        g.fill   = GridBagConstraints.HORIZONTAL;

        // Row 0 – directory picker
        JLabel dirLbl = makeLabel("Save Directory:", true);

        dirField = new JTextField(
            System.getProperty("user.home") + File.separator + "js_saved", 42);
        dirField.setBackground(BG_INPUT);
        dirField.setForeground(Color.WHITE);
        dirField.setCaretColor(Color.WHITE);
        dirField.setFont(new Font("Consolas", Font.PLAIN, 12));
        dirField.setBorder(BorderFactory.createCompoundBorder(
            new LineBorder(new Color(70, 75, 88), 1),
            new EmptyBorder(5, 8, 5, 8)));

        JButton browseBtn = makeBtn("Browse", ACCENT, 90);

        g.gridx = 0; g.gridy = 0; g.weightx = 0;   card.add(dirLbl,    g);
        g.gridx = 1;              g.weightx = 1.0;  card.add(dirField,  g);
        g.gridx = 2;              g.weightx = 0;    card.add(browseBtn, g);

        // Row 1 – controls bar
        enableBtn = new JToggleButton("▶  Enable");
        enableBtn.setBackground(BTN_GREY);
        enableBtn.setForeground(Color.WHITE);
        enableBtn.setFont(new Font("Segoe UI", Font.BOLD, 12));
        enableBtn.setFocusPainted(false);
        enableBtn.setBorderPainted(false);
        enableBtn.setPreferredSize(new Dimension(120, 30));
        enableBtn.setCursor(Cursor.getPredefinedCursor(Cursor.HAND_CURSOR));

        statsLabel = new JLabel("Files saved: 0");
        statsLabel.setForeground(FG_MUTED);
        statsLabel.setFont(new Font("Segoe UI", Font.PLAIN, 12));

        JButton clearBtn = makeBtn("Clear Log",   BTN_GREY, 100);
        JButton openBtn  = makeBtn("Open Folder", BTN_GREY, 110);

        JPanel controls = new JPanel(new FlowLayout(FlowLayout.LEFT, 8, 0));
        controls.setBackground(BG_CARD);
        controls.add(enableBtn);
        controls.add(Box.createHorizontalStrut(16));
        controls.add(statsLabel);
        controls.add(Box.createHorizontalStrut(16));
        controls.add(clearBtn);
        controls.add(openBtn);

        g.gridx = 0; g.gridy = 1; g.gridwidth = 3; g.weightx = 1.0;
        card.add(controls, g);

        // Row 2 – analysis server integration
        JLabel serverLbl = makeLabel("Analysis Server:", true);

        serverBtn = new JToggleButton("⚡  Send to Server");
        serverBtn.setBackground(BTN_GREY);
        serverBtn.setForeground(Color.WHITE);
        serverBtn.setFont(new Font("Segoe UI", Font.BOLD, 12));
        serverBtn.setFocusPainted(false);
        serverBtn.setBorderPainted(false);
        serverBtn.setPreferredSize(new Dimension(170, 30));
        serverBtn.setCursor(Cursor.getPredefinedCursor(Cursor.HAND_CURSOR));
        serverBtn.setToolTipText("Stream captured JavaScript to jsgrepper-server for analysis");

        JLabel urlLbl = makeLabel("URL:", false);
        urlLbl.setBorder(new EmptyBorder(0, 16, 0, 4));

        serverUrlField = new JTextField("http://127.0.0.1:7788", 20);
        serverUrlField.setBackground(BG_INPUT);
        serverUrlField.setForeground(Color.WHITE);
        serverUrlField.setCaretColor(Color.WHITE);
        serverUrlField.setFont(new Font("Consolas", Font.PLAIN, 12));
        serverUrlField.setBorder(BorderFactory.createCompoundBorder(
            new LineBorder(new Color(70, 75, 88), 1),
            new EmptyBorder(4, 6, 4, 6)));
        serverUrlField.setToolTipText("Where jsgrepper-server is listening (see its --port flag)");

        serverStatusLabel = makeLabel("● not checked", false);
        serverStatusLabel.setForeground(FG_MUTED);
        serverStatusLabel.setBorder(new EmptyBorder(0, 12, 0, 0));

        JPanel serverControls = new JPanel(new FlowLayout(FlowLayout.LEFT, 4, 0));
        serverControls.setBackground(BG_CARD);
        serverControls.add(serverBtn);
        serverControls.add(urlLbl);
        serverControls.add(serverUrlField);
        serverControls.add(serverStatusLabel);

        card.add(serverLbl,      new GridBagConstraints() {{ gridx=0; gridy=2; gridwidth=1; weightx=0;   fill=GridBagConstraints.HORIZONTAL; insets=new Insets(5,6,5,6); }});
        card.add(serverControls, new GridBagConstraints() {{ gridx=1; gridy=2; gridwidth=2; weightx=1.0; fill=GridBagConstraints.HORIZONTAL; insets=new Insets(5,6,5,6); }});

        serverBtn.addItemListener(e -> {
            boolean on = serverBtn.isSelected();
            serverBtn.setText(on ? "⚡  Server ON" : "⚡  Send to Server");
            serverBtn.setBackground(on ? new Color(90, 60, 180) : BTN_GREY);
            if (on) {
                log("[SERVER] Streaming enabled → " + getServerUrl());
                probeServer();
            } else {
                log("[SERVER] Streaming disabled.");
                setServerStatus(false, "disabled");
            }
        });

        // ── log area ──────────────────────────────────────────────────────────
        logArea = new JTextArea();
        logArea.setEditable(false);
        logArea.setBackground(BG_LOG);
        logArea.setForeground(FG_GREEN);
        logArea.setFont(new Font("Consolas", Font.PLAIN, 12));
        logArea.setBorder(new EmptyBorder(8, 10, 8, 10));
        logArea.setLineWrap(false);

        JScrollPane scroll = new JScrollPane(logArea);
        scroll.setBorder(new LineBorder(new Color(55, 58, 68), 1, true));
        scroll.getViewport().setBackground(BG_LOG);

        JLabel logLbl = makeLabel("Activity Log", true);
        logLbl.setBorder(new EmptyBorder(10, 0, 4, 0));

        // ── wire up actions ───────────────────────────────────────────────────
        browseBtn.addActionListener(e -> {
            JFileChooser fc = new JFileChooser(dirField.getText());
            fc.setFileSelectionMode(JFileChooser.DIRECTORIES_ONLY);
            if (fc.showOpenDialog(this) == JFileChooser.APPROVE_OPTION) {
                dirField.setText(fc.getSelectedFile().getAbsolutePath());
                log("[CONFIG] Save directory → " + dirField.getText());
            }
        });

        enableBtn.addItemListener(e -> {
            boolean on = enableBtn.isSelected();
            enableBtn.setText(on ? "⏹  Disable" : "▶  Enable");
            enableBtn.setBackground(on ? new Color(50, 160, 80) : BTN_GREY);
            log(on ? "[INFO] Capturing enabled." : "[INFO] Capturing disabled.");
        });

        clearBtn.addActionListener(e -> logArea.setText(""));

        openBtn.addActionListener(e -> {
            try { Desktop.getDesktop().open(new File(dirField.getText())); }
            catch (IOException ex) { log("[ERROR] Cannot open folder: " + ex.getMessage()); }
        });

        // ── assemble layout ───────────────────────────────────────────────────
        JPanel topPanel = new JPanel(new BorderLayout(0, 8));
        topPanel.setBackground(BG_DARK);
        topPanel.add(header, BorderLayout.NORTH);
        topPanel.add(card,   BorderLayout.CENTER);
        topPanel.add(logLbl, BorderLayout.SOUTH);

        add(topPanel, BorderLayout.NORTH);
        add(scroll,   BorderLayout.CENTER);
    }

    // ── public API ────────────────────────────────────────────────────────────

    /** Whether the handler should capture JS responses. */
    public boolean isEnabled()       { return enableBtn.isSelected(); }

    /** Whether captured JS should be streamed to the analysis server. */
    public boolean isServerEnabled() { return serverBtn.isSelected(); }

    /** Base URL of the analysis server, without a trailing slash. */
    public String getServerUrl() {
        String url = serverUrlField.getText().trim();
        if (url.isEmpty()) url = "http://127.0.0.1:7788";
        if (!url.startsWith("http://") && !url.startsWith("https://")) url = "http://" + url;
        while (url.endsWith("/")) url = url.substring(0, url.length() - 1);
        return url;
    }

    /** Directory where JS files should be saved. */
    public String getSaveDir()  { return dirField.getText().trim(); }

    /** Wires the sender in so the tab can run health probes against it. */
    public void attachSender(JsServerSender sender) {
        this.sender = sender;
    }

    /** Updates the connection indicator next to the server URL. */
    public void setServerStatus(boolean ok, String detail) {
        SwingUtilities.invokeLater(() -> {
            serverStatusLabel.setText("● " + detail);
            serverStatusLabel.setForeground(ok ? FG_GREEN : new Color(220, 100, 100));
        });
    }

    private void probeServer() {
        JsServerSender s = this.sender;
        if (s != null) s.checkHealth();
    }

    /** Append a timestamped message to the log area (thread-safe). */
    public void log(String msg) {
        String line = "[" + LocalTime.now().format(T) + "] " + msg + "\n";
        SwingUtilities.invokeLater(() -> {
            logArea.append(line);
            logArea.setCaretPosition(logArea.getDocument().getLength());
        });
    }

    /** Increment the saved-files counter (thread-safe). */
    public void incrementSaved() {
        savedCount.incrementAndGet();
        refreshStats();
    }

    /** Increment the count of scripts accepted by the analysis server (thread-safe). */
    public void incrementSent() {
        sentCount.incrementAndGet();
        refreshStats();
    }

    private void refreshStats() {
        int saved = savedCount.get();
        int sent  = sentCount.get();
        SwingUtilities.invokeLater(() ->
            statsLabel.setText("Files saved: " + saved + "   ·   Sent to server: " + sent));
    }

    // ── private factory helpers ───────────────────────────────────────────────

    private static JLabel makeLabel(String text, boolean bold) {
        JLabel l = new JLabel(text);
        l.setForeground(Color.LIGHT_GRAY);
        l.setFont(new Font("Segoe UI", bold ? Font.BOLD : Font.PLAIN, 13));
        return l;
    }

    private static JButton makeBtn(String text, Color bg, int width) {
        JButton b = new JButton(text);
        b.setBackground(bg);
        b.setForeground(Color.WHITE);
        b.setFont(new Font("Segoe UI", Font.PLAIN, 12));
        b.setFocusPainted(false);
        b.setBorderPainted(false);
        b.setPreferredSize(new Dimension(width, 30));
        b.setCursor(Cursor.getPredefinedCursor(Cursor.HAND_CURSOR));
        return b;
    }
}
