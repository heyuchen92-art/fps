const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;

// ==========================================
// 1. 原生 RFC 6455 WebSocket 协议（零依赖）
// ==========================================
const clients = new Set();

function encodeFrame(data) {
    const payload = Buffer.from(data, 'utf8');
    const len = payload.length;
    let header;

    if (len < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x81;
        header[1] = len;
    } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
}

function parseFrames(buffer, onMessage, onClose) {
    let offset = 0;
    while (offset + 2 <= buffer.length) {
        const byte1 = buffer[offset];
        const byte2 = buffer[offset + 1];
        const opcode = byte1 & 0x0f;
        const isMasked = (byte2 & 0x80) !== 0;
        let payloadLen = byte2 & 0x7f;
        let headerLen = 2;

        if (payloadLen === 126) {
            if (offset + 4 > buffer.length) break;
            payloadLen = buffer.readUInt16BE(offset + 2);
            headerLen = 4;
        } else if (payloadLen === 127) {
            if (offset + 10 > buffer.length) break;
            payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
            headerLen = 10;
        }

        const maskLen = isMasked ? 4 : 0;
        const totalLen = headerLen + maskLen + payloadLen;
        if (offset + totalLen > buffer.length) break;

        if (opcode === 0x8) {
            onClose();
            return Buffer.alloc(0);
        }

        if (opcode === 0x1 || opcode === 0x2) {
            const payload = Buffer.alloc(payloadLen);
            if (isMasked) {
                const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4);
                const encoded = buffer.subarray(offset + headerLen + 4, offset + totalLen);
                for (let i = 0; i < payloadLen; i++) {
                    payload[i] = encoded[i] ^ mask[i % 4];
                }
            } else {
                buffer.copy(payload, 0, offset + headerLen, offset + totalLen);
            }
            onMessage(payload.toString('utf8'));
        }
        offset += totalLen;
    }
    return buffer.subarray(offset);
}

const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('3D Pro FPS WSS Server Running');
});

server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();

    const acceptKey = crypto
        .createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');

    socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
    );

    const ws = {
        socket,
        isOpen: true,
        send(obj) {
            if (this.isOpen && !socket.destroyed) {
                try {
                    socket.write(encodeFrame(typeof obj === 'string' ? obj : JSON.stringify(obj)));
                } catch (e) {
                    this.isOpen = false;
                }
            }
        }
    };

    clients.add(ws);
    handleConnection(ws);

    let recvBuffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
        recvBuffer = Buffer.concat([recvBuffer, chunk]);
        recvBuffer = parseFrames(
            recvBuffer,
            (msg) => ws.onmessage && ws.onmessage(msg),
            () => {
                if (ws.isOpen) {
                    ws.isOpen = false;
                    clients.delete(ws);
                    ws.onclose && ws.onclose();
                    socket.end();
                }
            }
        );
    });

    const cleanup = () => {
        if (ws.isOpen) {
            ws.isOpen = false;
            clients.delete(ws);
            ws.onclose && ws.onclose();
        }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
});

// ==========================================
// 2. 数据持久化（邮箱账号与好友）
// ==========================================
const DB_FILE = path.join(__dirname, 'users.json');
let usersDB = {};

function loadDB() {
    if (fs.existsSync(DB_FILE)) {
        try { usersDB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { usersDB = {}; }
    }
}
function saveDB() {
    try { fs.writeFileSync(DB_FILE, JSON.stringify(usersDB, null, 2)); } catch (e) {}
}
loadDB();

function hashPassword(pw) {
    return crypto.createHash('sha256').update(String(pw)).digest('hex');
}

// ==========================================
// 3. 安全随机复活点检测（防止刷新/复活卡进方块）
// ==========================================
const MAP_OBSTACLES = {
    cyber_arena: [
        { x: -12, z: 12, w: 5, d: 3 }, { x: 12, z: -12, w: 5, d: 3 },
        { x: -16, z: 0, w: 3, d: 7 }, { x: 16, z: 0, w: 3, d: 7 },
        { x: -24, z: -24, w: 16, d: 16 }, { x: 24, z: 24, w: 16, d: 16 },
        { x: 0, z: 0, w: 18, d: 18 }
    ],
    desert_ruins: [
        { x: -12, z: 0, w: 4, d: 14 }, { x: 12, z: 0, w: 4, d: 14 },
        { x: 0, z: -18, w: 14, d: 3 }, { x: 0, z: 18, w: 14, d: 3 },
        { x: -24, z: -24, w: 16, d: 16 }, { x: 24, z: 24, w: 16, d: 16 },
        { x: 0, z: 0, w: 18, d: 18 }
    ],
    ice_fortress: [
        { x: -14, z: -14, w: 6, d: 6 }, { x: 14, z: 14, w: 6, d: 6 },
        { x: -14, z: 14, w: 6, d: 6 }, { x: 14, z: -14, w: 6, d: 6 },
        { x: -24, z: -24, w: 16, d: 16 }, { x: 24, z: 24, w: 16, d: 16 },
        { x: 0, z: 0, w: 18, d: 18 }
    ]
};

function getSafeRandomSpawn(mapId) {
    const obsList = MAP_OBSTACLES[mapId] || MAP_OBSTACLES.cyber_arena;
    const margin = 2.5;

    for (let attempt = 0; attempt < 80; attempt++) {
        const rx = (Math.random() - 0.5) * 80;
        const rz = (Math.random() - 0.5) * 80;
        let blocked = false;

        for (const b of obsList) {
            if (Math.abs(rx - b.x) < (b.w / 2 + margin) && Math.abs(rz - b.z) < (b.d / 2 + margin)) {
                blocked = true;
                break;
            }
        }
        if (!blocked) return { x: rx, z: rz };
    }
    return { x: 0, z: 36 };
}

// ==========================================
// 4. 地图投票系统 & 房间管理
// ==========================================
const ARENA_HALF = 48;
const PLAYER_RADIUS = 1.2;
const BULLET_SPEED = 2.2;
const DUEL_WIN_SCORE = 5;

const MAPS = ['cyber_arena', 'desert_ruins', 'ice_fortress'];
const ITEM_TYPES = ['heal', 'speed', 'damage'];

let currentPublicMap = 'cyber_arena';
const mapVotes = {}; // email -> mapId
let voteRoundEndsAt = Date.now() + 45000;

const onlineUsers = {};
const players = {};
let bullets = [];
let items = [];
const duelRooms = {};
let nextItemId = 1;

function getRandomColor() {
    return `hsl(${Math.floor(Math.random() * 360)}, 85%, 60%)`;
}

function getVoteSummary() {
    const counts = { cyber_arena: 0, desert_ruins: 0, ice_fortress: 0 };
    for (const email in mapVotes) {
        if (onlineUsers[email] && counts[mapVotes[email]] !== undefined) {
            counts[mapVotes[email]]++;
        }
    }
    return {
        type: 'vote_update',
        currentMap: currentPublicMap,
        counts,
        timeLeft: Math.max(0, Math.ceil((voteRoundEndsAt - Date.now()) / 1000))
    };
}

function broadcastAllOnline(data) {
    const frame = encodeFrame(JSON.stringify(data));
    for (const email in onlineUsers) {
        const ws = onlineUsers[email];
        if (ws && ws.isOpen && !ws.socket.destroyed) {
            try { ws.socket.write(frame); } catch (e) {}
        }
    }
}

// 每秒广播投票倒计时，每 45 秒自动结算高票地图
setInterval(() => {
    const now = Date.now();
    if (now >= voteRoundEndsAt) {
        const summary = getVoteSummary();
        let bestMap = currentPublicMap;
        let maxVotes = -1;
        for (const m of MAPS) {
            if (summary.counts[m] > maxVotes) {
                maxVotes = summary.counts[m];
                bestMap = m;
            }
        }
        // 清空本轮投票，开启下一轮 45 秒
        for (const k in mapVotes) delete mapVotes[k];
        voteRoundEndsAt = now + 45000;

        if (bestMap !== currentPublicMap && maxVotes > 0) {
            currentPublicMap = bestMap;
            spawnItemsForRoom('public_lobby', currentPublicMap, 9);
            for (const email in players) {
                if (players[email].room === 'public_lobby') {
                    const spawn = getSafeRandomSpawn(currentPublicMap);
                    players[email].mapId = currentPublicMap;
                    players[email].x = spawn.x;
                    players[email].y = 1.7;
                    players[email].z = spawn.z;
                    onlineUsers[email]?.send({
                        type: 'public_map_switched',
                        mapId: currentPublicMap,
                        x: spawn.x,
                        z: spawn.z
                    });
                }
            }
        }
    }
    broadcastAllOnline(getVoteSummary());
}, 1000);

function spawnItemsForRoom(roomId, mapId, count = 8) {
    items = items.filter(it => it.room !== roomId);
    for (let i = 0; i < count; i++) {
        const pt = getSafeRandomSpawn(mapId);
        items.push({
            id: nextItemId++,
            room: roomId,
            mapId,
            type: ITEM_TYPES[i % ITEM_TYPES.length],
            x: pt.x,
            y: 1.2,
            z: pt.z,
            active: true,
            respawnAt: 0
        });
    }
}

spawnItemsForRoom('public_lobby', currentPublicMap, 9);

function broadcastToRoom(roomId, data) {
    const frame = encodeFrame(JSON.stringify(data));
    for (const email in players) {
        if (players[email].room === roomId) {
            const ws = onlineUsers[email];
            if (ws && ws.isOpen && !ws.socket.destroyed) {
                try { ws.socket.write(frame); } catch (e) {}
            }
        }
    }
}

function sendFriendList(email) {
    const user = usersDB[email];
    const ws = onlineUsers[email];
    if (!user || !ws) return;

    const friendsInfo = user.friends.map(fEmail => {
        const fUser = usersDB[fEmail];
        const isOnline = Boolean(onlineUsers[fEmail]);
        const p = players[fEmail];
        let status = '离线';
        if (isOnline && p) {
            if (p.room === 'menu') status = '主页面';
            else if (p.room.startsWith('bot_')) status = '人机训练中';
            else if (p.room.startsWith('duel_')) status = '1v1决斗中';
            else status = '公共大厅';
        }
        return {
            email: fEmail,
            username: fUser ? fUser.username : fEmail,
            online: isOnline,
            status
        };
    });

    const requestsInfo = user.friendRequests.map(reqEmail => {
        const reqUser = usersDB[reqEmail];
        return { email: reqEmail, username: reqUser ? reqUser.username : reqEmail };
    });

    ws.send({ type: 'friends_update', friends: friendsInfo, requests: requestsInfo });
}

function notifyFriendsStatusChange(email) {
    const user = usersDB[email];
    if (!user) return;
    user.friends.forEach(fEmail => {
        if (onlineUsers[fEmail]) sendFriendList(fEmail);
    });
}

function setPlayerToMenu(email) {
    const user = usersDB[email];
    players[email] = {
        id: email,
        username: user.username,
        room: 'menu',
        mapId: currentPublicMap,
        x: 0, y: 1.7, z: 0, yaw: 0, pitch: 0,
        hp: 100, score: 0,
        color: players[email]?.color || getRandomColor(),
        speedBuffUntil: 0,
        damageBuffUntil: 0
    };
    items = items.filter(it => it.room !== `bot_${email}`);
    bullets = bullets.filter(b => b.room !== `bot_${email}`);
    notifyFriendsStatusChange(email);
}

function enterPublicLobby(email) {
    const spawn = getSafeRandomSpawn(currentPublicMap);
    Object.assign(players[email], {
        room: 'public_lobby',
        mapId: currentPublicMap,
        x: spawn.x,
        y: 1.7,
        z: spawn.z,
        hp: 100,
        speedBuffUntil: 0,
        damageBuffUntil: 0
    });
    notifyFriendsStatusChange(email);
    onlineUsers[email]?.send({
        type: 'entered_room',
        mode: 'public',
        roomId: 'public_lobby',
        mapId: currentPublicMap,
        x: spawn.x,
        z: spawn.z
    });
}

function enterBotRoom(email, chosenMapId) {
    const mapId = MAPS.includes(chosenMapId) ? chosenMapId : currentPublicMap;
    const roomId = `bot_${email}`;
    const spawn = getSafeRandomSpawn(mapId);

    Object.assign(players[email], {
        room: roomId,
        mapId,
        x: spawn.x,
        y: 1.7,
        z: spawn.z,
        hp: 100,
        score: 0,
        speedBuffUntil: 0,
        damageBuffUntil: 0
    });

    spawnItemsForRoom(roomId, mapId, 6);
    notifyFriendsStatusChange(email);
    onlineUsers[email]?.send({
        type: 'entered_room',
        mode: 'bot',
        roomId,
        mapId,
        x: spawn.x,
        z: spawn.z
    });
}

function startDuel(email1, email2) {
    const roomId = `duel_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const mapId = currentPublicMap;
    duelRooms[roomId] = { id: roomId, mapId, p1: email1, p2: email2 };

    const sp1 = getSafeRandomSpawn(mapId);
    const sp2 = getSafeRandomSpawn(mapId);

    if (players[email1]) {
        Object.assign(players[email1], {
            room: roomId, mapId, x: sp1.x, y: 1.7, z: sp1.z, yaw: 0, hp: 100, score: 0,
            speedBuffUntil: 0, damageBuffUntil: 0
        });
    }
    if (players[email2]) {
        Object.assign(players[email2], {
            room: roomId, mapId, x: sp2.x, y: 1.7, z: sp2.z, yaw: Math.PI, hp: 100, score: 0,
            speedBuffUntil: 0, damageBuffUntil: 0
        });
    }

    bullets = bullets.filter(b => b.ownerId !== email1 && b.ownerId !== email2);
    spawnItemsForRoom(roomId, mapId, 6);

    const payload = {
        type: 'duel_start',
        roomId,
        mapId,
        winScore: DUEL_WIN_SCORE,
        p1: { email: email1, username: usersDB[email1].username, x: sp1.x, z: sp1.z },
        p2: { email: email2, username: usersDB[email2].username, x: sp2.x, z: sp2.z }
    };

    onlineUsers[email1]?.send(payload);
    onlineUsers[email2]?.send(payload);
    notifyFriendsStatusChange(email1);
    notifyFriendsStatusChange(email2);
}

function endDuel(roomId, winnerEmail, reason = 'normal') {
    const room = duelRooms[roomId];
    if (!room) return;

    const { p1, p2, mapId } = room;
    const scores = {};
    if (players[p1]) scores[usersDB[p1].username] = players[p1].score;
    if (players[p2]) scores[usersDB[p2].username] = players[p2].score;

    const payload = {
        type: 'duel_end',
        winnerEmail,
        winnerName: winnerEmail && usersDB[winnerEmail] ? usersDB[winnerEmail].username : '无',
        reason,
        scores,
        mapId
    };

    [p1, p2].forEach(email => {
        onlineUsers[email]?.send(payload);
        if (players[email]) {
            enterPublicLobby(email);
        }
    });

    bullets = bullets.filter(b => b.room !== roomId);
    items = items.filter(it => it.room !== roomId);
    delete duelRooms[roomId];
}

function handleConnection(ws) {
    let currentUserEmail = null;

    ws.onmessage = (rawMsg) => {
        try {
            const data = JSON.parse(rawMsg);

            if (data.type === 'register') {
                const email = String(data.email || '').trim().toLowerCase();
                const username = String(data.username || '').trim().slice(0, 12);
                const password = String(data.password || '');

                if (!email || !email.includes('@') || !username || password.length < 4) {
                    return ws.send({ type: 'auth_error', message: '请填写有效邮箱、名字及至少4位密码' });
                }
                if (usersDB[email]) {
                    return ws.send({ type: 'auth_error', message: '该邮箱已被注册' });
                }

                usersDB[email] = {
                    email, username, passwordHash: hashPassword(password),
                    friends: [], friendRequests: []
                };
                saveDB();
                return ws.send({ type: 'register_success', message: '注册成功！请使用邮箱和密码登录' });
            }

            if (data.type === 'login') {
                const email = String(data.email || '').trim().toLowerCase();
                const password = String(data.password || '');
                const user = usersDB[email];

                if (!user || user.passwordHash !== hashPassword(password)) {
                    return ws.send({ type: 'auth_error', message: '邮箱或密码错误' });
                }
                if (onlineUsers[email]) {
                    return ws.send({ type: 'auth_error', message: '该账号已在线' });
                }

                currentUserEmail = email;
                onlineUsers[email] = ws;
                setPlayerToMenu(email);

                ws.send({
                    type: 'login_success',
                    user: { email, username: user.username },
                    voteState: getVoteSummary()
                });
                sendFriendList(email);
                return;
            }

            if (!currentUserEmail || !players[currentUserEmail]) return;

            // 主页面进入多人大厅 / 独立人机房 / 返回主页面
            if (data.type === 'join_public') {
                enterPublicLobby(currentUserEmail);
                return;
            }
            if (data.type === 'join_bot_room') {
                enterBotRoom(currentUserEmail, data.mapId);
                return;
            }
            if (data.type === 'back_to_menu') {
                const room = players[currentUserEmail].room;
                if (room.startsWith('duel_') && duelRooms[room]) {
                    const duel = duelRooms[room];
                    const winner = duel.p1 === currentUserEmail ? duel.p2 : duel.p1;
                    endDuel(room, winner, '对方退出返回主页面');
                }
                setPlayerToMenu(currentUserEmail);
                ws.send({ type: 'returned_to_menu', voteState: getVoteSummary() });
                return;
            }

            // 投票切换公共地图
            if (data.type === 'vote_map') {
                if (MAPS.includes(data.mapId)) {
                    mapVotes[currentUserEmail] = data.mapId;
                    broadcastAllOnline(getVoteSummary());
                    ws.send({ type: 'toast', message: '投票成功！倒计时结束后最高票地图生效' });
                }
                return;
            }

            // 独立人机房间内的受伤与击杀
            if (data.type === 'bot_damage') {
                const p = players[currentUserEmail];
                if (!p.room.startsWith('bot_')) return;
                const dmg = Math.min(50, Math.max(1, Number(data.damage) || 10));
                p.hp -= dmg;
                if (p.hp <= 0) {
                    const spawn = getSafeRandomSpawn(p.mapId);
                    p.hp = 100;
                    p.x = spawn.x;
                    p.y = 1.7;
                    p.z = spawn.z;
                    ws.send({ type: 'respawn', x: p.x, y: p.y, z: p.z });
                    ws.send({ type: 'kill_feed', killer: data.botName || '🤖 战术机器人', victim: p.username, isDouble: false });
                }
                return;
            }

            if (data.type === 'bot_killed') {
                const p = players[currentUserEmail];
                if (!p.room.startsWith('bot_')) return;
                p.score += 1;
                ws.send({
                    type: 'kill_feed',
                    killer: p.username,
                    victim: data.botName || '🤖 战术机器人',
                    isDouble: Boolean(data.isDouble)
                });
                return;
            }

            if (data.type === 'add_friend') {
                const targetQuery = String(data.target || '').trim().toLowerCase();
                let targetEmail = usersDB[targetQuery] ? targetQuery : null;
                if (!targetEmail) {
                    for (const e in usersDB) {
                        if (usersDB[e].username.toLowerCase() === targetQuery) { targetEmail = e; break; }
                    }
                }
                if (!targetEmail) return ws.send({ type: 'toast', message: '未找到该玩家' });
                if (targetEmail === currentUserEmail) return ws.send({ type: 'toast', message: '不能加自己为好友' });

                const me = usersDB[currentUserEmail];
                const targetUser = usersDB[targetEmail];
                if (me.friends.includes(targetEmail)) return ws.send({ type: 'toast', message: '你们已经是好友了' });
                if (targetUser.friendRequests.includes(currentUserEmail)) {
                    return ws.send({ type: 'toast', message: '已发送过申请，等待确认' });
                }

                targetUser.friendRequests.push(currentUserEmail);
                saveDB();
                ws.send({ type: 'toast', message: `已向 ${targetUser.username} 发送好友申请` });
                sendFriendList(targetEmail);
                return;
            }

            if (data.type === 'respond_friend') {
                const fromEmail = data.fromEmail;
                const accept = Boolean(data.accept);
                const me = usersDB[currentUserEmail];
                const other = usersDB[fromEmail];
                me.friendRequests = me.friendRequests.filter(e => e !== fromEmail);

                if (accept && other) {
                    if (!me.friends.includes(fromEmail)) me.friends.push(fromEmail);
                    if (!other.friends.includes(currentUserEmail)) other.friends.push(currentUserEmail);
                    ws.send({ type: 'toast', message: `已添加 ${other.username} 为好友` });
                    onlineUsers[fromEmail]?.send({ type: 'toast', message: `${me.username} 同意了好友申请` });
                }
                saveDB();
                sendFriendList(currentUserEmail);
                if (other) sendFriendList(fromEmail);
                return;
            }

            if (data.type === 'duel_invite') {
                const targetEmail = data.targetEmail;
                const mePlayer = players[currentUserEmail];
                const targetPlayer = players[targetEmail];
                if (!onlineUsers[targetEmail] || !targetPlayer) return ws.send({ type: 'toast', message: '对方不在线' });
                if (mePlayer.room.startsWith('duel_') || targetPlayer.room.startsWith('duel_')) {
                    return ws.send({ type: 'toast', message: '你或对方正在决斗中' });
                }
                onlineUsers[targetEmail].send({
                    type: 'duel_request',
                    fromEmail: currentUserEmail,
                    fromUsername: usersDB[currentUserEmail].username
                });
                ws.send({ type: 'toast', message: '已发出 1v1 决斗邀请...' });
                return;
            }

            if (data.type === 'duel_response') {
                const fromEmail = data.fromEmail;
                const accept = Boolean(data.accept);
                if (!onlineUsers[fromEmail] || !players[fromEmail]) return ws.send({ type: 'toast', message: '对方已离线' });
                if (!accept) {
                    return onlineUsers[fromEmail].send({
                        type: 'toast',
                        message: `${usersDB[currentUserEmail].username} 拒绝了你的 1v1 邀请`
                    });
                }
                startDuel(fromEmail, currentUserEmail);
                return;
            }

            if (data.type === 'leave_duel') {
                const room = players[currentUserEmail].room;
                if (room.startsWith('duel_') && duelRooms[room]) {
                    const duel = duelRooms[room];
                    const winner = duel.p1 === currentUserEmail ? duel.p2 : duel.p1;
                    endDuel(room, winner, '对方认输退出');
                }
                return;
            }

            if (data.type === 'update') {
                const p = players[currentUserEmail];
                if (p.room === 'menu') return;
                p.x = Math.max(-ARENA_HALF, Math.min(ARENA_HALF, Number(data.x) || 0));
                p.y = Math.max(1.7, Math.min(25, Number(data.y) || 1.7));
                p.z = Math.max(-ARENA_HALF, Math.min(ARENA_HALF, Number(data.z) || 0));
                p.yaw = Number(data.yaw) || 0;
                p.pitch = Number(data.pitch) || 0;
                return;
            }

            if (data.type === 'shoot') {
                const p = players[currentUserEmail];
                if (p.room === 'menu') return;
                const dirX = -Math.sin(p.yaw) * Math.cos(p.pitch);
                const dirY = Math.sin(p.pitch);
                const dirZ = -Math.cos(p.yaw) * Math.cos(p.pitch);
                const isDoubleDmg = Date.now() < p.damageBuffUntil;
                const baseDmg = data.weapon === 2 ? 75 : 25;

                bullets.push({
                    room: p.room,
                    ownerId: currentUserEmail,
                    x: p.x + dirX * 1.4,
                    y: p.y - 0.15 + dirY * 1.4,
                    z: p.z + dirZ * 1.4,
                    vx: dirX * BULLET_SPEED,
                    vy: dirY * BULLET_SPEED,
                    vz: dirZ * BULLET_SPEED,
                    damage: isDoubleDmg ? baseDmg * 2 : baseDmg,
                    color: isDoubleDmg ? '#facc15' : (data.weapon === 2 ? '#f43f5e' : '#38bdf8')
                });
                return;
            }
        } catch (err) {}
    };

    ws.onclose = () => {
        if (currentUserEmail) {
            const p = players[currentUserEmail];
            if (p && p.room.startsWith('duel_') && duelRooms[p.room]) {
                const duel = duelRooms[p.room];
                const winner = duel.p1 === currentUserEmail ? duel.p2 : duel.p1;
                endDuel(p.room, winner, '对手断开连接');
            }
            items = items.filter(it => it.room !== `bot_${currentUserEmail}`);
            bullets = bullets.filter(b => b.room !== `bot_${currentUserEmail}`);
            delete mapVotes[currentUserEmail];
            delete onlineUsers[currentUserEmail];
            delete players[currentUserEmail];
            notifyFriendsStatusChange(currentUserEmail);
        }
    };
}

// 60FPS 主循环
setInterval(() => {
    const now = Date.now();

    items.forEach(it => {
        if (!it.active && now >= it.respawnAt) it.active = true;
        if (!it.active) return;

        for (const email in players) {
            const p = players[email];
            if (p.room !== it.room) continue;
            if (Math.hypot(p.x - it.x, p.z - it.z) < 2.2 && Math.abs((p.y - 1.7) - (it.y - 1.2)) < 2.5) {
                it.active = false;
                it.respawnAt = now + 10000;
                if (it.type === 'heal') p.hp = Math.min(100, p.hp + 50);
                if (it.type === 'speed') p.speedBuffUntil = now + 8000;
                if (it.type === 'damage') p.damageBuffUntil = now + 8000;
                onlineUsers[email]?.send({ type: 'item_picked', itemType: it.type });
                break;
            }
        }
    });

    for (let i = bullets.length - 1; i >= 0; i--) {
        const b = bullets[i];
        b.x += b.vx;
        b.y += b.vy;
        b.z += b.vz;

        if (Math.abs(b.x) > ARENA_HALF || Math.abs(b.z) > ARENA_HALF || b.y < 0 || b.y > 40) {
            bullets.splice(i, 1);
            continue;
        }

        for (const email in players) {
            const p = players[email];
            if (p.room !== b.room || email === b.ownerId) continue;

            const dx = b.x - p.x;
            const dy = b.y - (p.y - 0.5);
            const dz = b.z - p.z;
            if (Math.hypot(dx, dz) < PLAYER_RADIUS && Math.abs(dy) < 1.6) {
                p.hp -= b.damage;
                onlineUsers[b.ownerId]?.send({
                    type: 'hit_confirm',
                    x: b.x, y: b.y, z: b.z,
                    damage: b.damage
                });
                bullets.splice(i, 1);

                if (p.hp <= 0) {
                    const killer = players[b.ownerId];
                    if (killer) {
                        killer.score += 1;
                        broadcastToRoom(b.room, {
                            type: 'kill_feed',
                            killer: killer.username,
                            victim: p.username,
                            isDouble: b.damage >= 50
                        });

                        if (b.room.startsWith('duel_') && duelRooms[b.room]) {
                            if (killer.score >= DUEL_WIN_SCORE) {
                                endDuel(b.room, b.ownerId, '率先达到 5 杀获胜！');
                                break;
                            }
                        }
                    }

                    const spawn = getSafeRandomSpawn(p.mapId);
                    p.hp = 100;
                    p.speedBuffUntil = 0;
                    p.damageBuffUntil = 0;
                    p.x = spawn.x;
                    p.y = 1.7;
                    p.z = spawn.z;
                    onlineUsers[email]?.send({ type: 'respawn', x: p.x, y: p.y, z: p.z });
                }
                break;
            }
        }
    }

    const activeRooms = new Set(['public_lobby', ...Object.keys(duelRooms)]);
    for (const email in players) {
        if (players[email].room.startsWith('bot_')) activeRooms.add(players[email].room);
    }

    activeRooms.forEach(roomId => {
        const roomPlayers = {};
        for (const email in players) {
            if (players[email].room === roomId) {
                const p = players[email];
                roomPlayers[email] = {
                    ...p,
                    hasSpeed: now < p.speedBuffUntil,
                    hasDamage: now < p.damageBuffUntil
                };
            }
        }
        const roomBullets = bullets.filter(b => b.room === roomId);
        const roomItems = items.filter(it => it.room === roomId && it.active);

        broadcastToRoom(roomId, {
            type: 'state',
            roomId,
            players: roomPlayers,
            bullets: roomBullets,
            items: roomItems
        });
    });
}, 1000 / 60);

server.listen(PORT, () => {
    console.log(`3D 射击游戏服务器（主页面 + 地图投票 + 独立人机房 + 安全复活）已启动，端口: ${PORT}`);
});
