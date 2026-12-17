import com.yuejing.reader.core.source.*;
import kotlinx.serialization.json.*;
import okhttp3.OkHttpClient;
import java.net.URI;
import java.util.*;
import java.util.regex.Pattern;

/** One request, one cookie jar and script context. Only reviewed, stateless rules. */
final class VideoEngine {
    final BookSource source;
    final SourceEngine engine;
    final String origin;
    final Pattern details, episodes;

    VideoEngine(String raw, OkHttpClient client, Pattern details, Pattern episodes) {
        var parsed = BookSourceJson.INSTANCE.parse(raw);
        if (parsed.getInvalidCount() != 0 || parsed.getSources().size() != 1)
            throw new IllegalArgumentException("single-source-required");
        var entry = parsed.getSources().get(0);
        var video = entry.getSource();
        if (video.getBookSourceType() != 4 || video.getRuleSearch() == null ||
            video.getRuleToc() == null || video.getRuleContent() == null)
            throw new IllegalArgumentException("video-required");
        // The shared reader gates all four stages on type 0. Adapt only this private copy.
        var fields = new LinkedHashMap<>((JsonObject)Json.Default.parseToJsonElement(entry.getRawJson()));
        fields.put("bookSourceType", JsonElementKt.JsonPrimitive(0));
        source = BookSourceJson.INSTANCE.decode(new JsonObject(fields).toString());
        origin = source.getBookSourceUrl().replaceFirst("/+$", "");
        engine = new SourceEngine(client, ignored -> kotlin.Unit.INSTANCE);
        this.details = details;
        this.episodes = episodes;
    }

    private String path(String url, Pattern allowed) {
        if (!url.startsWith(origin + "/") || !allowed.matcher(url.substring(origin.length())).matches())
            throw new IllegalArgumentException("invalid-path");
        return url.substring(origin.length());
    }

    static Map<String,String> metadata(String id, String title, String poster, String intro, String remarks, String kind) {
        var data = new HashMap<String,String>();
        data.put("videoId", id);
        data.put("title", title);
        data.put("poster", poster);
        data.put("description", intro);
        data.put("remarks", remarks);
        data.put("typeName", kind);
        var year = Pattern.compile("年份[：:]?\\s*((?:19|20)\\d{2})").matcher(Objects.toString(kind, ""));
        if (year.find()) data.put("year", year.group(1));
        return data;
    }

    Map<String,?> search(String query) {
        var items = new ArrayList<Object>();
        for (var row : engine.search(source, query, 1)) {
            if (!row.getBookUrl().startsWith(origin + "/")) continue;
            var id = row.getBookUrl().substring(origin.length());
            if (details.matcher(id).matches())
                items.add(metadata(id, row.getName(), row.getCoverUrl(), row.getIntro(), row.getLastChapter(), row.getKind()));
            if (items.size() == 30) break;
        }
        return Map.of("items", items);
    }

    Map<String,?> detail(String id) {
        var book = engine.bookDetail(source, origin + path(origin + id, details));
        var lines = new LinkedHashMap<String,List<Object>>();
        for (var chapter : engine.toc(source, book)) {
            if (chapter.isVolume()) continue;
            var parts = chapter.getTitle().split("·", 2);
            var line = parts.length == 2 ? parts[0] : "default";
            var rows = lines.computeIfAbsent(line, k -> new ArrayList<>());
            rows.add(Map.of("title", parts[parts.length-1], "episodeId", path(chapter.getUrl(), episodes), "order", rows.size()));
        }
        return Map.of("video", metadata(id, book.getName(), book.getCoverUrl(), book.getIntro(), book.getLastChapter(), book.getKind()),
            "lines", lines.entrySet().stream().map(e -> Map.of("lineId", e.getKey(), "episodes", e.getValue())).toList());
    }

    Map<String,?> play(String id, String episode) {
        String url = origin + path(origin + id, details);
        var book = new BookDetail("", "", url, url, null, null, null, null, null);
        var chapter = new TocChapter("", origin + path(origin + episode, episodes), false);
        return media(engine.content(source, book, chapter, null));
    }

    static Map<String,String> media(String text) {
        var raw = text.split("#", 2)[0].strip();
        var uri = URI.create(raw);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null
            || uri.getPort() != -1 || !uri.getPath().matches("(?i).+\\.(m3u8|mp4)"))
            throw new IllegalArgumentException("unsupported-media");
        return Map.of("url", raw, "type", uri.getPath().toLowerCase(Locale.ROOT).endsWith(".m3u8") ? "hls" : "file");
    }
}
