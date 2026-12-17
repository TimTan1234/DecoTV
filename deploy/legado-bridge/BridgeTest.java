import com.sun.net.httpserver.HttpServer;
import okhttp3.*;
import java.net.*;
import java.net.http.*;
import java.nio.file.*;
import java.util.*;
import net.minidev.json.JSONValue;

/** HTTP contract test against a local Bridge and optional offline upstream recordings. */
public class BridgeTest {
    static final String token = "a".repeat(32);
    static final HttpClient http = HttpClient.newHttpClient();
    static URI base;
    static String call(String path, String body, int status, String auth) throws Exception {
        var req = HttpRequest.newBuilder(base.resolve(path)).header("Authorization", "Bearer " + auth);
        if (body!=null) req.POST(HttpRequest.BodyPublishers.ofString(body));
        var result = http.send(req.build(), HttpResponse.BodyHandlers.ofString());
        if (result.statusCode()!=status) throw new AssertionError(path+" "+result.statusCode()+" "+result.body());
        return result.body();
    }

    public static void main(String[] args) throws Exception {
        var data = Files.createTempDirectory("legado-test");
        var client = Bridge.network();
        if (args.length>0) client = client.newBuilder().addInterceptor(chain -> {
            var req = chain.request();
            var path = req.url().encodedPath();
            String key = path.contains("/import/") ? "decosource" : path.contains("search") ? "xbt-search" :
                (path.contains("play") ? "xbt-p" : "xbt-") + path.split("/id/")[1].split("[./]")[0];
            return new Response.Builder().request(req).code(200).message("OK").protocol(Protocol.HTTP_1_1)
                .body(ResponseBody.create(Files.readAllBytes(Path.of(args[0],key)), MediaType.get("text/html;charset=utf-8"))).build();
        }).build();
        var app = new Bridge(data,token,client);
        var rule = app.rules.get("9e86c8f4-501d-4c41-a37d-5d05586116d9");
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1",0),4);
        base = URI.create("http://127.0.0.1:"+server.getAddress().getPort()+"/v1/");
        server.createContext("/v1/",app::handle);
        server.start();
        try {
            call("health",null,401,"wrong");
            call("health",null,200,token);
            call("import","{\"url\":\"https://localhost/\"}",400,token);
            call("search","{}",400,token);
            call("search"," ".repeat(8193),413,token);
            for (var addr: List.of("127.0.0.1","10.1.2.3","169.254.169.254","::1","100.64.0.1"))
                if (Bridge.publicV4(InetAddress.getByName(addr))) throw new AssertionError();
            try {
                app.restricted(rule.host()).newCall(new Request.Builder().url("https://localhost").build()).execute();
                throw new AssertionError();
            } catch (java.io.IOException expected) {}
            if (args.length>0) {
                var result = call("import",JSONValue.toJSONString(Map.of("url",Bridge.PREFIX+rule.id())),200,token);
                if (!result.contains(rule.digest())) throw new AssertionError();
                var input = Map.of("sourceId",rule.id(),"identity",rule.digest(),"query","三体",
                    "videoId","/index.php/vod/detail/id/63397.html","episodeId","/index.php/vod/play/id/63397/sid/1/nid/1.html");
                var body = JSONValue.toJSONString(input);
                if (!call("search",body,200,token).contains("三体剧版")) throw new AssertionError();
                if (!call("detail",body,200,token).contains("第30集")) throw new AssertionError();
                if (!call("play",body,200,token).contains(".m3u8")) throw new AssertionError();
                Files.writeString(data.resolve(rule.digest()),"changed");
                if (!call("search",body,400,token).contains("digest-mismatch")) throw new AssertionError();
            }
            System.out.println("Bridge HTTP tests passed");
        } finally {
            server.stop(0);
            Files.deleteIfExists(data.resolve(rule.digest()));
            Files.delete(data);
        }
    }
}
