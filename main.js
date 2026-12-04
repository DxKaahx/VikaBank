const { app, BrowserWindow, ipcMain } = require('electron');
const { randomUUID } = require('crypto');
const path = require('path');
const fs = require('fs');
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, onSnapshot, runTransaction } = require('firebase/firestore');
const { autoUpdater } = require('electron-updater');
const firebaseConfig = require('./firebase-config');

const db = getFirestore(initializeApp(firebaseConfig));
const settingsFile = path.join(app.getPath('userData'), 'settings.json');
const legacyFile = path.join(app.getPath('userData'), 'data.json');

let win;
let roomRef = null;
let unsubscribe = null;

// ---------- local settings (per device) ----------
function loadSettings() {
    try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); }
    catch { return {}; }
}

function saveSettings(settings) {
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
}

// ---------- shared room data ----------
function createEmptyRoom(name) {
    return {
        users: {
            p1: { name: name || 'Usuário', points: 0 },
            p2: { name: 'Parceiro(a)', points: 0 }
        },
        kisses: {
            p1OwesP2: 0,
            p2OwesP1: 0
        },
        missions: [],     // { id, title, reward, from, to, status: 'pending' | 'done' }
        history: [],      // { id, timestamp, text, amount, to }  (amount < 0 = spent)
        storeItems: [],   // { id, title, price, owner }  owner = who offers the item
        purchases: []     // { id, itemId, title, price, buyer, seller, status: 'pending' | 'delivered', timestamp }
    };
}

// guarantees every field exists, even for rooms created before a feature was added
function normalizeRoom(data) {
    data.users = data.users || {};
    data.users.p1 = data.users.p1 || { name: 'Usuário', points: 0 };
    data.users.p2 = data.users.p2 || { name: 'Parceiro(a)', points: 0 };
    data.kisses = { p1OwesP2: 0, p2OwesP1: 0, ...(data.kisses || {}) };
    data.missions = data.missions || [];
    data.history = data.history || [];
    data.storeItems = data.storeItems || [];
    data.purchases = data.purchases || [];
    return data;
}

function importLegacyData(room) {
    try {
        if (!fs.existsSync(legacyFile)) return room;

        const old = JSON.parse(
            fs.readFileSync(legacyFile, 'utf8')
        );

        const me = old.users?.me || {};
        const her = old.users?.her || {};
        const oldKisses = old.kisses || {};

        const role = (id) => id === 'me' ? 'p1' : 'p2';

        room.users.p1.points = me.points ?? 0;
        room.users.p2.points = her.points ?? 0;

        room.kisses = {
            p1OwesP2: oldKisses.meOwesHer ?? 0,
            p2OwesP1: oldKisses.herOwesMe ?? 0
        };

        room.missions = (Array.isArray(old.missions) ? old.missions : [])
            .map(m => ({
                ...m,
                from: role(m.from),
                to: role(m.to)
            }));

        room.history = (Array.isArray(old.history) ? old.history : [])
            .map(h => ({
                ...h,
                to: h.to ? role(h.to) : null
            }));

    } catch (error) {
        console.error('Erro ao importar dados antigos:', error);
    }

    return room;
}

function pushHistory(data, text, amount, to) {
    data.history.unshift({ id: randomUUID(), timestamp: Date.now(), text, amount, to });
    data.history = data.history.slice(0, 100); // keeps the document small
}

// every change goes through a transaction, so two devices never overwrite each other.
// throwing an Error inside an action cancels the transaction and the message reaches the UI.
const actions = {
    gift(data, { from, to, amount, reason }) {
        if (!Number.isInteger(amount) || amount <= 0) throw new Error('Quantidade inválida');
        data.users[to].points += amount;
        pushHistory(
            data,
            `${data.users[from].name} deu pontos para ${data.users[to].name}${reason ? ': ' + reason : ''}`,
            amount,
            to
        );
    },

    createMission(data, { from, to, title, reward }) {
        data.missions.push({ id: randomUUID(), title, reward, from, to, status: 'pending' });
    },

    confirmMission(data, { id }) {
        const mission = data.missions.find(m => m.id === id);
        if (!mission || mission.status === 'done') return;
        mission.status = 'done';
        data.users[mission.to].points += mission.reward;
        pushHistory(data, `Missão cumprida: ${mission.title}`, mission.reward, mission.to);
    },

    // "by" is the creditor: only the person who receives the kisses changes what the other owes.
    // delta can be any non-zero integer and the total may go negative (kisses paid in advance).
    changeKisses(data, { by, delta }) {
        if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000) {
            throw new Error('Quantidade inválida');
        }
        const debtor = by === 'p1' ? 'p2' : 'p1';
        const key = debtor === 'p1' ? 'p1OwesP2' : 'p2OwesP1';
        data.kisses[key] += delta;
    },

    // ---------- store ----------
    addStoreItem(data, { owner, title, price }) {
        if (!title || !Number.isInteger(price) || price <= 0) throw new Error('Item inválido');
        data.storeItems.push({ id: randomUUID(), title, price, owner });
    },

    removeStoreItem(data, { id, by }) {
        const item = data.storeItems.find(i => i.id === id);
        if (!item || item.owner !== by) return;
        data.storeItems = data.storeItems.filter(i => i.id !== id);
    },

    buyItem(data, { id, buyer }) {
        const item = data.storeItems.find(i => i.id === id);
        if (!item) throw new Error('Esse item não existe mais');
        if (item.owner === buyer) throw new Error('Você não pode comprar da sua própria loja');
        if (data.users[buyer].points < item.price) throw new Error('Pontos insuficientes');

        data.users[buyer].points -= item.price;
        data.purchases.unshift({
            id: randomUUID(),
            itemId: item.id,
            title: item.title,
            price: item.price,
            buyer,
            seller: item.owner,
            status: 'pending',
            timestamp: Date.now()
        });
        data.purchases = data.purchases.slice(0, 100);
        pushHistory(data, `Compra na loja: ${item.title}`, -item.price, buyer);
    },

    deliverPurchase(data, { id, by }) {
        const purchase = data.purchases.find(p => p.id === id);
        if (!purchase || purchase.seller !== by) return;
        purchase.status = 'delivered';
    }
};

async function runAction(type, payload) {
    if (!actions[type]) throw new Error('Ação desconhecida: ' + type);

    await runTransaction(db, async (tx) => {
        const snap = await tx.get(roomRef);
        if (!snap.exists()) throw new Error('Espaço não encontrado');
        const data = normalizeRoom(snap.data());
        actions[type](data, payload);
        tx.set(roomRef, data);
    });
}

function startSync(roomCode) {
    if (unsubscribe) unsubscribe();
    roomRef = doc(db, 'rooms', roomCode);
    unsubscribe = onSnapshot(
        roomRef,
        (snap) => win.webContents.send('sync:update', snap.exists() ? normalizeRoom(snap.data()) : null),
        (error) => win.webContents.send('sync:error', error.message)
    );
}

// ---------- IPC ----------
ipcMain.handle('settings:load', () => loadSettings());

ipcMain.handle('settings:patch', (_, patch) => {
    const settings = { ...loadSettings(), ...patch };
    saveSettings(settings);
    return settings;
});

ipcMain.handle('room:create', async (_, { name }) => {
    try {
        const roomCode = randomUUID();
        await setDoc(doc(db, 'rooms', roomCode), importLegacyData(createEmptyRoom(name)));
        saveSettings({ ...loadSettings(), role: 'p1', roomCode });
        startSync(roomCode);
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message };
    }
});

ipcMain.handle('room:join', async (_, { name, code }) => {
    try {
        const ref = doc(db, 'rooms', code);
        await runTransaction(db, async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists()) throw new Error('Código não encontrado');
            const data = normalizeRoom(snap.data());
            data.users.p2.name = name;
            tx.set(ref, data);
        });
        saveSettings({ ...loadSettings(), role: 'p2', roomCode: code });
        startSync(code);
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message };
    }
});

ipcMain.handle('room:leave', () => {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    roomRef = null;
    const { role, roomCode, ...rest } = loadSettings();
    saveSettings(rest);
    return true;
});

ipcMain.handle('sync:start', () => {
    const { roomCode } = loadSettings();
    if (roomCode) startSync(roomCode);
    return true;
});

ipcMain.handle('action', async (_, { type, payload }) => {
    try {
        await runAction(type, payload);
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message };
    }
});

// controls of our own title bar
ipcMain.handle('window:minimize', () => { if (win) win.minimize(); });
ipcMain.handle('window:close', () => { if (win) win.close(); });

// ---------- auto update (GitHub Releases) ----------
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;  // also checks again every 6 hours
let lastUpdateStatus = { state: 'idle' };

function setUpdateStatus(status) {
    lastUpdateStatus = status;
    if (win && !win.isDestroyed()) win.webContents.send('update:changed', status);
}

function checkForUpdates() {
    if (!app.isPackaged) return Promise.resolve();  // no updates while running with "npm start"
    // failures are already reported through the 'error' event below
    return autoUpdater.checkForUpdates().catch(() => { });
}

function setupAutoUpdater() {
    if (!app.isPackaged) return;

    autoUpdater.autoDownload = true;          // downloads in the background
    autoUpdater.autoInstallOnAppQuit = true;  // if she ignores the banner, it installs when the app is closed

    autoUpdater.on('checking-for-update', () => setUpdateStatus({ state: 'checking' }));
    autoUpdater.on('update-not-available', () => setUpdateStatus({ state: 'none' }));
    autoUpdater.on('update-available', (info) =>
        setUpdateStatus({ state: 'downloading', version: info.version, percent: 0 }));
    autoUpdater.on('download-progress', (progress) =>
        setUpdateStatus({ state: 'downloading', version: lastUpdateStatus.version, percent: Math.round(progress.percent) }));
    autoUpdater.on('update-downloaded', (info) =>
        setUpdateStatus({ state: 'ready', version: info.version }));
    autoUpdater.on('error', (error) => setUpdateStatus({ state: 'error', message: error.message }));

    checkForUpdates();
    setInterval(checkForUpdates, UPDATE_CHECK_INTERVAL_MS);
}

ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('update:status', () => lastUpdateStatus);
ipcMain.handle('update:check', async () => {
    await checkForUpdates();
    return { dev: !app.isPackaged };
});
ipcMain.handle('update:install', () => {
    // silent install + relaunch right after, so she never sees an installer window
    autoUpdater.quitAndInstall(true, true);
});

// ---------- window ----------
function createWindow() {
    win = new BrowserWindow({
        width: 420,
        height: 820,
        minWidth: 360,
        minHeight: 600,
        frame: false,              // no native border and no native title bar
        backgroundColor: '#0b0b0d',
        maximizable: false,        // also stops the double-click on the title bar from maximizing
        fullscreenable: false,
        webPreferences: { preload: path.join(__dirname, 'preload.js') }
    });
    win.setMenuBarVisibility(false);
    win.loadFile('src/index.html');
}

app.whenReady().then(() => {
    app.setAppUserModelId('com.bonzinho.bank');  // must match "appId" in electron-builder.yml
    createWindow();
    setupAutoUpdater();
});
app.on('window-all-closed', () => app.quit());