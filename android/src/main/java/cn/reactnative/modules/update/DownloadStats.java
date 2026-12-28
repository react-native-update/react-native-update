package cn.reactnative.modules.update;

import java.util.ArrayDeque;
import java.util.Iterator;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The latest transfers of this process, kept in memory until JS takes them
 * for its speed report (getDownloadStats). Native code never sends them.
 */
final class DownloadStats {
    // More than one update's worth: three strategies over a few mirrors.
    private static final int MAX_ENTRIES = 16;

    private static final class Entry {
        final String hash;
        final JSONObject stats;

        Entry(String hash, JSONObject stats) {
            this.hash = hash;
            this.stats = stats;
        }
    }

    private static final ArrayDeque<Entry> entries = new ArrayDeque<>();

    private DownloadStats() {
    }

    static void record(String hash, TransferMonitor monitor, String url, boolean ok) {
        JSONObject stats;
        try {
            stats = monitor.toStats(url, ok);
        } catch (JSONException e) {
            return;
        }
        synchronized (entries) {
            if (entries.size() >= MAX_ENTRIES) {
                entries.removeFirst();
            }
            entries.addLast(new Entry(hash, stats));
        }
    }

    /** Removes and returns the transfers for hash, oldest first, as a JSON array. */
    static String take(String hash) {
        JSONArray taken = new JSONArray();
        synchronized (entries) {
            Iterator<Entry> iterator = entries.iterator();
            while (iterator.hasNext()) {
                Entry entry = iterator.next();
                if (entry.hash.equals(hash)) {
                    taken.put(entry.stats);
                    iterator.remove();
                }
            }
        }
        return taken.toString();
    }
}
