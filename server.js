const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const { OAuth2Client } = require("google-auth-library");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const oauthClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
const rooms = new Map();

function makeCode(len = 6) {
  return crypto.randomBytes(len).toString("base64url").slice(0, len).toUpperCase();
}

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function buildRoles(count) {
  const wolves = Math.max(1, Math.floor(count / 3));
  const roles = Array(wolves).fill("Loup-Garou");
  if (count >= 5) roles.push("Voyante");
  if (count >= 7) roles.push("Sorcière");
  while (roles.length < count) roles.push("Villageois");
  return shuffle(roles);
}

function roomPlayersSummary(room) {
  return Array.from(room.players.values()).map((p) => ({
    socketId: p.socketId,
    name: p.name,
    alive: p.alive,
    isHost: p.socketId === room.hostSocketId
  }));
}

async function verifyGoogleUser(credential) {
  if (!credential) return null;
  if (oauthClient) {
    const ticket = await oauthClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    return { sub: payload.sub, name: payload.name || payload.email || "Joueur" };
  }
  try {
    const parts = credential.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return { sub: payload.sub || crypto.randomUUID(), name: payload.name || "Joueur" };
  } catch (_) {
    return null;
  }
}

io.on("connection", (socket) => {
  socket.on("auth_google", async ({ credential }, cb) => {
    const user = await verifyGoogleUser(credential);
    if (!user) return cb?.({ ok: false, error: "فشل التحقق من حساب Google" });
    socket.data.user = user;
    cb?.({ ok: true, user });
  });

  socket.on("create_room", ({ maxPlayers }, cb) => {
    const user = socket.data.user;
    if (!user) return cb?.({ ok: false, error: "سجّل الدخول بجوجل أولاً" });
    const limit = Math.min(16, Math.max(4, Number(maxPlayers) || 8));
    const code = makeCode(6);
    const room = { code, hostSocketId: socket.id, maxPlayers: limit, phase: "lobby", players: new Map() };
    room.players.set(socket.id, { socketId: socket.id, sub: user.sub, name: user.name, role: null, alive: true });
    rooms.set(code, room);
    socket.join(code);
    socket.data.code = code;
    io.to(code).emit("room_update", { code, phase: room.phase, maxPlayers: room.maxPlayers, players: roomPlayersSummary(room) });
    cb?.({ ok: true, code, maxPlayers: limit });
  });

  socket.on("join_room", ({ code }, cb) => {
    const user = socket.data.user;
    if (!user) return cb?.({ ok: false, error: "سجّل الدخول بجوجل أولاً" });
    const cleanCode = String(code || "").trim().toUpperCase();
    const room = rooms.get(cleanCode);
    if (!room) return cb?.({ ok: false, error: "الجلسة غير موجودة" });
    if (room.phase !== "lobby") return cb?.({ ok: false, error: "اللعبة بدأت بالفعل" });
    if (room.players.size >= room.maxPlayers) return cb?.({ ok: false, error: "الجلسة ممتلئة" });
    room.players.set(socket.id, { socketId: socket.id, sub: user.sub, name: user.name, role: null, alive: true });
    socket.join(cleanCode);
    socket.data.code = cleanCode;
    io.to(cleanCode).emit("room_update", { code: cleanCode, phase: room.phase, maxPlayers: room.maxPlayers, players: roomPlayersSummary(room) });
    cb?.({ ok: true, code: cleanCode, maxPlayers: room.maxPlayers });
  });

  socket.on("start_game", (_, cb) => {
    const { code } = socket.data || {};
    const room = rooms.get(code);
    if (!room || room.hostSocketId !== socket.id) return cb?.({ ok: false, error: "المضيف فقط يمكنه بدء الجلسة" });
    if (room.players.size < 4) return cb?.({ ok: false, error: "تحتاج 4 لاعبين على الأقل" });
    const entries = Array.from(room.players.values());
    const roles = buildRoles(entries.length);
    entries.forEach((player, idx) => {
      player.role = roles[idx];
      player.alive = true;
      io.to(player.socketId).emit("your_role", { role: player.role });
    });
    room.phase = "night";
    io.to(code).emit("room_update", { code, phase: room.phase, maxPlayers: room.maxPlayers, players: roomPlayersSummary(room) });
    cb?.({ ok: true });
  });

  socket.on("set_phase", ({ phase }) => {
    const { code } = socket.data || {};
    const room = rooms.get(code);
    if (!room || room.hostSocketId !== socket.id || !["lobby", "night", "day"].includes(phase)) return;
    room.phase = phase;
    io.to(code).emit("room_update", { code, phase: room.phase, maxPlayers: room.maxPlayers, players: roomPlayersSummary(room) });
  });

  socket.on("chat_message", ({ text }) => {
    const { code, user } = socket.data || {};
    const room = rooms.get(code);
    if (!room || !user || typeof text !== "string") return;
    const clean = text.trim().slice(0, 400);
    if (!clean) return;
    const sender = room.players.get(socket.id);
    if (!sender) return;
    const payload = {
      senderId: socket.id,
      senderName: user.name,
      isHost: room.hostSocketId === socket.id,
      channel: room.phase === "night" && sender.role === "Loup-Garou" ? "wolves" : "public",
      text: clean,
      at: Date.now()
    };
    if (payload.channel === "wolves") {
      room.players.forEach((p) => { if (p.role === "Loup-Garou") io.to(p.socketId).emit("chat_message", payload); });
    } else {
      io.to(code).emit("chat_message", payload);
    }
  });

  socket.on("voice_join", () => {
    const { code } = socket.data || {};
    if (code) socket.to(code).emit("voice_peer_joined", { peerId: socket.id, name: socket.data.user?.name || "Joueur" });
  });

  socket.on("voice_signal", ({ targetId, data }) => {
    const { code } = socket.data || {};
    if (code && targetId && data) io.to(targetId).emit("voice_signal", { fromId: socket.id, name: socket.data.user?.name || "Joueur", data });
  });

  socket.on("disconnect", () => {
    const { code } = socket.data || {};
    const room = rooms.get(code);
    if (!room) return;
    room.players.delete(socket.id);
    if (room.hostSocketId === socket.id) room.hostSocketId = room.players.keys().next().value || null;
    if (room.players.size === 0) return rooms.delete(code);
    socket.to(code).emit("voice_peer_left", { peerId: socket.id });
    io.to(code).emit("room_update", { code, phase: room.phase, maxPlayers: room.maxPlayers, players: roomPlayersSummary(room) });
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Loup-Garou server on http://localhost:${PORT}`));
