// Fallback "listen here" links when no allowed file was found. Search pages of the big services:
// the user listens there; the agent never downloads from them.
import { primaryArtist } from "./match.js";

export function listenLinks(song) {
  const q = encodeURIComponent(`${primaryArtist(song.artist)} ${song.title}`);
  return [
    song.buy && { label: "Apple Music", url: song.buy },
    { label: "YouTube Music", url: "https://music.youtube.com/search?q=" + q },
    { label: "Bandcamp", url: "https://bandcamp.com/search?item_type=t&q=" + q },
    { label: "SoundCloud", url: "https://soundcloud.com/search/sounds?q=" + q }
  ].filter(Boolean);
}
