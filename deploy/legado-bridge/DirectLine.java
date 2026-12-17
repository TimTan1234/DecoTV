import java.io.IOException;
import java.net.URLDecoder;
import java.util.*;
import java.util.regex.Pattern;
import kotlinx.serialization.json.*;
import okhttp3.*;
import org.jsoup.Jsoup;
import static java.nio.charset.StandardCharsets.UTF_8;

/** 77大片网 mixes third-party embeds with HLS. Never send an embed to a resolver. */
final class DirectLine {
    static final String ORIGIN = "https://www.77dpw.vip";
    private final OkHttpClient client;
    private final JsonObject headers;

    DirectLine(OkHttpClient client, String header) {
        this.client = client;
        headers = (JsonObject) Json.Default.parseToJsonElement(header);
    }

    private String fetch(String path) throws IOException {
        var request = new Request.Builder().url(ORIGIN + path);
        for (String name : List.of("User-Agent", "Referer", "Accept"))
            request.header(name, Bridge.field(headers, name));
        try (var response = client.newCall(request.build()).execute()) {
            return Objects.requireNonNull(response.body()).string();
        }
    }

    Map<String,?> detail(String id, String filmId, Pattern episodes) throws IOException {
        var doc = Jsoup.parse(fetch(id), ORIGIN);
        var tabs = doc.select("#y-playList [data-dropdown-value]");
        var lists = doc.select("div.module-play-list");
        if (tabs.size() != lists.size()) throw new IllegalArgumentException("ambiguous-lines");
        var rows = new ArrayList<Object>();
        var prefix = "/vodplay/" + filmId + "-";
        for (int i = 0; i < tabs.size(); i++) {
            if (!"极速".equals(tabs.get(i).attr("data-dropdown-value").trim())) continue;
            for (var anchor : lists.get(i).select("a.module-play-list-link[href]")) {
                String href = anchor.attr("href");
                if (!href.startsWith(prefix) || !episodes.matcher(href).matches()) continue;
                rows.add(Map.of("episodeId", href, "title", anchor.text(), "order", rows.size()));
            }
            break;
        }
        var tags = doc.select(".module-info-tag-link a");
        var video = VideoEngine.metadata(id, doc.select(".module-info-heading h1").text(),
            doc.select(".module-info-poster img").attr("abs:data-original"),
            doc.select(".module-info-introduction-content").text(), "", tags.text());
        tags.eachText().stream().filter(t -> t.matches("(19|20)[0-9]{2}")).findFirst()
            .ifPresent(year -> video.put("year", year));
        return Map.of("video", video, "lines", rows.isEmpty() ? List.of() :
            List.of(Map.of("lineId", "极速", "episodes", rows)));
    }

    Map<String,?> play(String episode) throws IOException {
        var scripts = Jsoup.parse(fetch(episode)).select("script");
        for (var script : scripts) {
            var data = script.data().trim();
            int eq = data.indexOf('=');
            if (eq < 0 || !data.substring(0,eq).trim().matches("(?:var\\s+)?player_aaaa")) continue;
            var json = data.substring(eq+1).trim().replaceFirst(";$", "");
            if (!(Json.Default.parseToJsonElement(json) instanceof JsonObject player)) break;
            if (!"jsm3u8".equals(Bridge.field(player, "from"))) break;
            var url = Bridge.field(player, "url");
            if (!(player.get("encrypt") instanceof JsonPrimitive encoding)) break;
            if (!Set.of("0", "2").contains(encoding.getContent())) break;
            if ("2".equals(encoding.getContent()))
                url = URLDecoder.decode(new String(Base64.getDecoder().decode(url), UTF_8), UTF_8);
            var media = VideoEngine.media(url);
            if (!"hls".equals(media.get("type"))) break;
            return Map.of("url", media.get("url"), "type", "hls",
                "headers", Map.of("Referer", ORIGIN + "/"));
        }
        throw new IllegalArgumentException("unsupported-line");
    }
}
