package app.awic.remote;

import com.jcraft.jsch.HostKey;
import com.jcraft.jsch.JSch;
import com.jcraft.jsch.JSchException;
import com.jcraft.jsch.KeyPair;
import com.jcraft.jsch.Session;

import java.io.ByteArrayOutputStream;
import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.Collection;

/**
 * The app's own SSH tunnel (no ConnectBot needed): 127.0.0.1:localPort on the phone -> localhost:remotePort on the VM.
 * Plain Java (no Android classes), so it can be tested on a laptop with the same settings.
 * Algorithms are pinned to ones every Android version has (ECDSA keys, ECDH, AES, HMAC-SHA2):
 * Ed25519 / Curve25519 are missing on older phones.
 */
public final class Tunnel {
    static final String KEX = "ecdh-sha2-nistp256,ecdh-sha2-nistp384,diffie-hellman-group14-sha256";
    static final String HOST_KEYS = "ecdsa-sha2-nistp256,rsa-sha2-512,rsa-sha2-256";
    static final String CIPHERS = "aes128-gcm@openssh.com,aes256-gcm@openssh.com,aes128-ctr,aes256-ctr";
    static final String MACS = "hmac-sha2-256-etm@openssh.com,hmac-sha2-256,hmac-sha2-512";
    static final String PUBKEYS = "ecdsa-sha2-nistp256";

    /** A friendly message for the connect screen. */
    public static final class Failure extends Exception {
        public final String kind; // network | auth | hostkey | other
        Failure(String kind, String message, Throwable cause) {
            super(message, cause);
            this.kind = kind;
        }
    }

    public static final class Result {
        public final Session session;
        public final int localPort;
        public final String hostFingerprint;
        Result(Session s, int p, String f) { session = s; localPort = p; hostFingerprint = f; }
    }

    private Tunnel() { }

    /** New ECDSA P-256 key pair: { private key (PEM), public key line for authorized_keys }. */
    public static String[] generateKey(String comment) throws JSchException {
        JSch jsch = new JSch();
        KeyPair kp = KeyPair.genKeyPair(jsch, KeyPair.ECDSA, 256);
        ByteArrayOutputStream priv = new ByteArrayOutputStream();
        ByteArrayOutputStream pub = new ByteArrayOutputStream();
        kp.writePrivateKey(priv);
        kp.writePublicKey(pub, comment);
        kp.dispose();
        return new String[] { priv.toString(), pub.toString().trim() };
    }

    /** OpenSSH-style fingerprint (SHA256:...) of a base64 key blob. */
    public static String fingerprint(String base64Blob) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(Base64.getDecoder().decode(base64Blob));
            return "SHA256:" + Base64.getEncoder().withoutPadding().encodeToString(d);
        } catch (Exception e) {
            return "?";
        }
    }

    /**
     * Connects and forwards. pinned = accepted server fingerprints (empty = trust on first use: the caller
     * stores result.hostFingerprint and passes it next time).
     */
    public static Result open(String privateKeyPem, String publicKeyLine, String host, int port, String user,
                              int remotePort, int localPort, Collection<String> pinned) throws Failure {
        Session s = null;
        try {
            JSch jsch = new JSch();
            byte[] pub = publicKeyLine == null ? null : publicKeyLine.getBytes(StandardCharsets.UTF_8);
            jsch.addIdentity("awic-app", privateKeyPem.getBytes(StandardCharsets.UTF_8), pub, null);
            s = jsch.getSession(user, host, port);
            s.setConfig("StrictHostKeyChecking", "no"); // checked by hand below, against the pinned fingerprints
            s.setConfig("PreferredAuthentications", "publickey");
            s.setConfig("kex", KEX);
            s.setConfig("server_host_key", HOST_KEYS);
            s.setConfig("cipher.s2c", CIPHERS);
            s.setConfig("cipher.c2s", CIPHERS);
            s.setConfig("mac.s2c", MACS);
            s.setConfig("mac.c2s", MACS);
            s.setConfig("PubkeyAcceptedAlgorithms", PUBKEYS);
            s.setServerAliveInterval(20_000);
            s.setServerAliveCountMax(3);
            s.connect(15_000);

            HostKey hk = s.getHostKey();
            String fp = fingerprint(hk.getKey());
            if (pinned != null && !pinned.isEmpty() && !pinned.contains(fp)) {
                s.disconnect();
                throw new Failure("hostkey", "The server's fingerprint is not the one this app trusts (" + fp
                        + "). If you rebuilt the VM, reset the trusted server in Advanced.", null);
            }
            int lp;
            try {
                lp = s.setPortForwardingL("127.0.0.1", localPort, "localhost", remotePort);
            } catch (JSchException busy) {
                lp = s.setPortForwardingL("127.0.0.1", 0, "localhost", remotePort); // port taken: any free one
            }
            return new Result(s, lp, fp);
        } catch (Failure f) {
            throw f;
        } catch (Exception e) {
            if (s != null) s.disconnect();
            throw explain(e, host, port);
        }
    }

    static Failure explain(Exception e, String host, int port) {
        Throwable c = e;
        while (c.getCause() != null && c.getCause() != c) c = c.getCause();
        String m = String.valueOf(e.getMessage());
        if (c instanceof UnknownHostException)
            return new Failure("network", "Can't find " + host + ". Check the server address and that mobile data or Wi-Fi is on.", e);
        if (c instanceof SocketTimeoutException || m.contains("timeout") || m.contains("timed out"))
            return new Failure("network", "No answer from " + host + ":" + port + ". The network may block this port, or the VM is off.", e);
        if (c instanceof ConnectException || c instanceof NoRouteToHostException)
            return new Failure("network", "Can't reach " + host + ":" + port + " (" + c.getMessage() + ").", e);
        if (m.contains("Auth fail") || m.contains("Auth cancel") || m.contains("USERAUTH fail"))
            return new Failure("auth", "The server doesn't know this phone's key yet. Share the key below and add it to the VM.", e);
        return new Failure("other", "Couldn't connect: " + m, e);
    }
}
