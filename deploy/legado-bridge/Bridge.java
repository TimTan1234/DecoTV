import com.sun.net.httpserver.*;
import kotlinx.serialization.json.*;
import net.minidev.json.JSONValue;
import okhttp3.*;
import java.io.*;
import java.net.*;
import java.nio.file.*;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.*;
import java.util.regex.Pattern;
import static java.nio.charset.StandardCharsets.UTF_8;

/** The mounted manifest is the trust root. Neither callers nor downloaded rules set the allowlist. */
public final class Bridge {
    static final String PREFIX = "https://shuyuan-api.yiove.com/import/book-source/";
    static final int LIMIT = 2 * 1024 * 1024;
    record Rule(String id, String digest, String host, Pattern detail, Pattern play) {
        VideoEngine open(byte[] bytes, OkHttpClient client) throws Exception {
            if (!digest.equals(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))))
                throw new IllegalArgumentException("digest-mismatch");
            var video = new VideoEngine(new String(bytes, UTF_8), client, detail, play);
            if (!video.origin.equals("https://" + host)) throw new IllegalArgumentException("origin-mismatch");
            return video;
        }
    }
    final Map<String, Rule> rules = new HashMap<>();
    final Path dir;
    final byte[] authorization;
    final OkHttpClient base;
    final Semaphore work = new Semaphore(4);

    Bridge(Path dir, String token, OkHttpClient client) throws IOException {
        this.dir = Files.createDirectories(dir);
        if (token == null || !token.matches("[!-~]{32,256}")) throw new IllegalArgumentException("LEGADO_BRIDGE_TOKEN");
        authorization = ("Bearer " + token).getBytes(UTF_8);
        base = client;
        for (var line : Files.readAllLines(Path.of("sources.tsv"))) {
            if (line.isBlank() || line.startsWith("#")) continue;
            var f = line.split("\t");
            if (f.length != 5 || !f[0].matches("[a-f0-9-]{36}") || !f[1].matches("[a-f0-9]{64}"))
                throw new IOException("invalid manifest");
            var rule = new Rule(f[0], f[1], f[2], Pattern.compile(f[3]), Pattern.compile(f[4]));
            // A capturing group, when present, binds both paths to the same film.
            int groups = rule.detail().matcher("").groupCount();
            if (groups != rule.play().matcher("").groupCount() || groups > 1 ||
                (DirectLine.ORIGIN.equals("https://" + rule.host()) && groups != 1))
                throw new IOException("invalid film binding");
            rules.put(f[0], rule);
        }
    }

    static boolean publicV4(InetAddress ip) {
        if (!(ip instanceof Inet4Address) || ip.isSiteLocalAddress() || ip.isLoopbackAddress()
            || ip.isLinkLocalAddress() || ip.isAnyLocalAddress()) return false;
        byte[] bytes = ip.getAddress();
        int a = bytes[0]&255, b = bytes[1]&255;
        return a > 0 && a < 224 && !(a == 100 && b >= 64 && b <= 127)
            && !(a == 198 && (b == 18 || b == 19)) && !(a == 192 && b == 0);
    }

    static OkHttpClient network() {
        return new OkHttpClient.Builder().proxy(Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
            .callTimeout(7, TimeUnit.SECONDS).dns(host -> {
                var ips = Dns.SYSTEM.lookup(host).stream().filter(Bridge::publicV4).toList();
                if (ips.isEmpty()) throw new UnknownHostException();
                return ips;
            }).build();
    }

    OkHttpClient restricted(String host) {
        // Per-request memoization avoids downloading the identical detail and TOC page twice.
        var pages = new HashMap<HttpUrl, Response>();
        var builder = base.newBuilder();
        builder.interceptors().add(0, chain -> {
            var request = chain.request();
            var url = request.url();
            if (!url.isHttps() || url.port()!=443 || !url.host().equals(host) || !request.method().equals("GET")
                || !url.username().isEmpty() || !url.password().isEmpty() || pages.size() >= 4)
                throw new IOException("blocked");
            var previous = pages.get(url);
            if (previous != null) return previous.newBuilder().body(previous.peekBody(LIMIT)).build();
            try (var res = chain.proceed(request)) {
                if (!res.isSuccessful()) throw new IOException("upstream");
                var body = Objects.requireNonNull(res.body());
                var bytes = body.byteStream().readNBytes(LIMIT+1);
                if (bytes.length > LIMIT) throw new IOException("limit");
                var copy = res.newBuilder().body(ResponseBody.create(bytes, body.contentType())).build();
                pages.put(url, copy);
                return copy.newBuilder().body(copy.peekBody(LIMIT)).build();
            }
        });
        return builder.build();
    }

    static String field(JsonObject input, String key) {
        if (input.get(key) instanceof JsonPrimitive p && p.isString() && !p.getContent().isBlank()
            && p.getContent().length() <= 512) return p.getContent();
        throw new IllegalArgumentException("invalid-field");
    }

    Map<String,?> dispatch(String path, JsonObject input) throws Exception {
        if (path.equals("/v1/health")) return Map.of("ready",true);
        if (path.equals("/v1/import")) {
            var url = field(input,"url");
            var rule = rules.values().stream().filter(r -> url.equals(PREFIX + r.id())).findFirst()
                .orElseThrow(() -> new IllegalArgumentException("unreviewed"));
            var request = new Request.Builder().url(url).build();
            try (var response = restricted("shuyuan-api.yiove.com").newCall(request).execute()) {
                byte[] bytes = Objects.requireNonNull(response.body()).bytes();
                var video = rule.open(bytes, restricted(rule.host()));
                Path temp = Files.createTempFile(dir, "rule", ".tmp");
                try {
                    Files.write(temp, bytes);
                    Files.move(temp, dir.resolve(rule.digest()), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                } finally { Files.deleteIfExists(temp); }
                return Map.of("id",rule.id(),"identity",rule.digest(),"name",video.source.getBookSourceName());
            }
        }
        var rule = rules.get(field(input,"sourceId"));
        if (rule == null || !rule.digest().equals(field(input,"identity")))
            throw new IllegalArgumentException("identity-mismatch");
        var video = rule.open(Files.readAllBytes(dir.resolve(rule.digest())), restricted(rule.host()));
        return switch (path) {
            case "/v1/search" -> video.search(field(input,"query"));
            case "/v1/detail" -> video.detail(field(input,"videoId"));
            case "/v1/play" -> video.play(field(input,"videoId"),field(input,"episodeId"));
            default -> throw new IllegalArgumentException("unknown");
        };
    }

    static void send(HttpExchange ex, int status, Object body) throws IOException {
        byte[] bytes = JSONValue.toJSONString(body).getBytes(UTF_8);
        ex.getResponseHeaders().set("Content-Type","application/json; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control","no-store");
        ex.sendResponseHeaders(status, bytes.length);
        ex.getResponseBody().write(bytes);
    }

    void handle(HttpExchange ex) throws IOException {
        try (ex) {
            var token = Objects.toString(ex.getRequestHeaders().getFirst("Authorization"),"");
            if (!MessageDigest.isEqual(authorization, token.getBytes(UTF_8))) {
                send(ex,401,Map.of("code","unauthorized")); return;
            }
            if (!work.tryAcquire()) { send(ex,429,Map.of("code","overloaded")); return; }
            try {
                var path = ex.getRequestURI().getPath();
                if (!ex.getRequestMethod().equals(path.equals("/v1/health") ? "GET" : "POST")) {
                    send(ex,405,Map.of("code","method")); return;
                }
                var data = ex.getRequestBody().readNBytes(8193);
                if (data.length > 8192) { send(ex,413,Map.of("code","limit")); return; }
                var input = Json.Default.parseToJsonElement(data.length == 0 ? "{}" : new String(data,UTF_8));
                if (!(input instanceof JsonObject obj)) throw new IllegalArgumentException();
                send(ex,200,dispatch(path,obj));
            } catch (IllegalArgumentException e) {
                var code = Objects.toString(e.getMessage(),"");
                send(ex,400,Map.of("code",Set.of("unreviewed","digest-mismatch","identity-mismatch","video-required").contains(code) ? code : "invalid"));
            } catch (Exception e) {
                send(ex,502,Map.of("code","upstream"));
            } finally { work.release(); }
        }
    }

    public static void main(String[] args) throws Exception {
        var app = new Bridge(Path.of("data"),System.getenv("LEGADO_BRIDGE_TOKEN"),network());
        var server = HttpServer.create(new InetSocketAddress(8788),16);
        server.createContext("/v1/",app::handle);
        server.setExecutor(new ThreadPoolExecutor(6,6,0,TimeUnit.SECONDS,new ArrayBlockingQueue<>(16),
            new ThreadPoolExecutor.CallerRunsPolicy()));
        server.start();
    }
}
