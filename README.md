# Whot

Play **Nigerian Whot** in the browser. The classic 54 card game with Hold on, Pick two, Suspension, General market and the wild Whot card.

**Live:** https://aphoe4x.github.io/whot/ and https://naija-whot.start.ng/ (rooms via https://whot-okjn.onrender.com)

## The rules

54 cards in five shapes: circles (12), triangles (12), crosses (9), squares (9), stars (7), plus five wild Whot cards numbered 20. No 6s, no 9s.

- Everyone is dealt **6 cards**, one card is flipped as the **call card** (always a plain number card, never a special).
- On your turn play a card matching the **shape** or the **number** of the call card, play a **Whot** on anything (and call the shape you want next), or **pick from the market** (ends your turn).

| Card | Effect |
| --- | --- |
| **1** Hold on | You play again |
| **2** Pick two | The next player draws 2, or plays another 2 to pass it on. Each pass adds 2 |
| **5** Pick three | Same with 5s. Each pass adds 3 |
| **8** Suspension | Next player misses a turn. A **star 8** misses two players (3+ players) |
| **14** General market | Everyone else picks 1, then you play again |
| **20** Whot | Wild. Call the shape for the next player |

When the market runs out, everything under the call card is shuffled into a new market. First to empty their hand wins the round and takes the point. The score runs like a football scoreline, for example 1 - 0, and carries into the next round.

## House rules

Before a game starts, the setup panel lets you set the table. The choices
are remembered on the device, and the room creator sends them to everyone
in the room.

- **Difficulty**: Guided glows the cards you can play, Strict leaves
  every card the same. Strict works the same in a room as against the AI.
- **Cards in play**: turn a special card off, such as **5 Pick three** or
  **20 Whot**, to leave it out of the deck. Once off, the card is not in
  play for either player.
- **Defending**: turn Pick two or Pick three off and the player hit must draw
  the cards instead of being able to pass the pick on with the same number.

## Phases

1. **Rules + board**: pure rules engine, playable table against a simple AI. Shipped.
2. **Multiplayer**: Node + Socket.IO realtime rooms with room codes, per-seat hidden hands, reconnect and carried scores. Shipped.
3. **Ship** (this): single Docker container on Render, then a portfolio card. Docker image shipped and deployed.

## Development

```bash
npm install
npm test        # engine suite + room/live-server suite (no test framework)
npm start       # http://localhost:3000  (serves the game + realtime rooms)
```

Two ways to play:

- **`npm start`** gives the full thing: open the URL in two windows (or share it with a friend), create a room, send the 6 character code. The server validates every move with the same engine the browser uses, so rules can never drift between client and server. Hands are hidden per seat: each player only ever receives their own cards plus counts.
- **GitHub Pages** (`https://aphoe4x.github.io/whot/`) serves the game as static files: single player against the AI works with no server at all, and multiplayer works too because the client falls back to the deployed Render server below.

The engine (`js/engine.js`) is pure ESM with no DOM access, so the exact same rules run in the browser and on the server.

## Realtime

Rooms live in memory and every move is checked by the same engine the browser uses. The server is tuned for many small two-player rooms: WebSocket is tried first with polling as a fallback, per-message deflate is off, messages are capped at 100 KB, static files are cached in memory, idle rooms are purged, and a per-socket throttle stops action spam. Creating or joining a new room releases the previous one so rooms cannot leak.

## Docker

The same game as one container, which is what Render runs in production:

```bash
docker build -t whot .
docker run -p 3000:3000 whot   # http://localhost:3000
```

The image ships only the game surface and the server: `index.html`, `style.css`, `js/`, `server/`. Tests, docs and dependencies for tests never leave your machine.

## License

MIT
