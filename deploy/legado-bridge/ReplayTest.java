import okhttp3.*;
import java.nio.file.*;
import java.util.*;
import java.util.regex.Pattern;

/** Optional offline replay. Fixtures remain outside the distribution. */
public class ReplayTest {
    interface Action { void run() throws Exception; }
    static void rejects(Action test) throws Exception {
        try { test.run(); throw new AssertionError("expected rejection"); }
        catch (IllegalArgumentException expected) {}
    }
    public static void main(String[] args) throws Exception {
        var dir = Path.of(args[0]);
        var raw = Files.readString(dir.resolve("decosource"));
        var rule = Files.readAllLines(Path.of("sources.tsv")).get(0).split("\t");
        var details = Pattern.compile(rule[3]);
        var episodes = Pattern.compile(rule[4]);
        var client = new OkHttpClient.Builder().addInterceptor(chain -> {
            var req = chain.request();
            var path = req.url().encodedPath();
            String key = path.contains("search") ? "search" :
                (path.contains("play") ? "p" : "") + path.split("/id/")[1].split("[./]")[0];
            return new Response.Builder().request(req).code(200).message("OK").protocol(Protocol.HTTP_1_1)
                .body(ResponseBody.create(Files.readAllBytes(dir.resolve("xbt-" + key)), MediaType.get("text/html;charset=utf-8"))).build();
        }).build();
        rejects(() -> new VideoEngine(raw.replaceFirst("bookSourceType\"\\s*:\\s*4","bookSourceType\":0"),client,details,episodes));
        rejects(() -> VideoEngine.media("暂无播放地址"));
        rejects(() -> VideoEngine.media("https://user@host/movie.mp4"));
        var video = new VideoEngine(raw, client, details, episodes);
        rejects(() -> video.detail("/admin"));
        var hits = (List<?>)video.search("三体").get("items");
        if (hits.size() != 9) throw new AssertionError(hits.size());
        for (int i=0; i<3; i++) {
            var id = (String)((Map<?,?>)hits.get(i)).get("videoId");
            var result = new VideoEngine(raw, client, details, episodes).detail(id);
            var line = (Map<?,?>)((List<?>)result.get("lines")).get(0);
            var rows = (List<?>)line.get("episodes");
            if (rows.size() != List.of(15,30,8).get(i)) throw new AssertionError(rows.size());
            var episode = (String)((Map<?,?>)rows.get(0)).get("episodeId");
            var media = new VideoEngine(raw, client, details, episodes).play(id, episode);
            if (!"hls".equals(media.get("type")) || media.get("url").toString().contains("#")) throw new AssertionError();
            System.out.println(id + " " + rows.size() + " HLS OK");
        }
    }
}
