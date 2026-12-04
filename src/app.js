let room = null;       // shared data, synced through Firestore
let settings = {};     // this device only: role, roomCode, hideValues
let currentTab = 'account';   // account | missions | kisses | store
let accountTab = 'balance';   // balance | history
let connectionError = null;

// store order lists show only the latest ones until the person expands them
const ORDERS_PREVIEW_LIMIT = 3;
const expandedLists = { myOrders: false, toDeliver: false };

// last amount typed on the kisses screen (survives re-renders)
let kissAmount = 1;

// auto-update (status comes from the main process)
let updateStatus = { state: 'idle' };
let appVersion = '';
let manualUpdateCheck = false;        // true after "Verificar atualizações" is pressed
let dismissedUpdateVersion = null;    // version whose banner she closed with "x"

const screen = document.getElementById('screen');
const topEl = document.getElementById('top');

const LIPS_SVG = `<svg class="lucide" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 12C5 9 8 8.5 12 10.5 16 8.5 19 9 21.5 12 19 16.5 16 18 12 18 8 18 5 16.5 2.5 12z"/><path d="M2.5 12C6 13.5 9 13 12 11.5 15 13 18 13.5 21.5 12"/></svg>`;

const icon = (name) => `<i data-lucide="${name}" class="ico"></i>`;
const myId = () => settings.role;
const partnerId = () => (settings.role === 'p1' ? 'p2' : 'p1');

// ---------- formatting ----------
const fmt = (n) => Number(n || 0).toLocaleString('pt-BR');
const plural = (n, one, many) => (Number(n) === 1 ? one : many);
// negative kiss values mean kisses paid in advance
const kissUnit = (n) => {
  const abs = Math.abs(n);
  const word = plural(abs, 'beijo', 'beijos');
  return n < 0 ? `${word} adiantado${abs === 1 ? '' : 's'}` : word;
};
const valueClass = (n) => (n < 0 ? 'credit' : '');
const mask = (text) => (settings.hideValues ? '***' : text);
const formatDate = (h) => (h.timestamp ? new Date(h.timestamp).toLocaleString('pt-BR') : h.date || '');
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

// ---------- kisses: two independent debts ----------
// only the creditor changes what the other one owes
const owesKey = (debtor) => (debtor === 'p1' ? 'p1OwesP2' : 'p2OwesP1');
const iOwe = () => room.kisses[owesKey(myId())] ?? 0;
const theyOweMe = () => room.kisses[owesKey(partnerId())] ?? 0;

// ---------- helpers ----------
function showToast(message, type = 'error') {   // type: 'error' | 'info'
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function createModal(html) {
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.innerHTML = `<div class="sheet">${html}</div>`;
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
  document.body.appendChild(modal);
  return modal;
}

// styled replacement for window.confirm(). "html" must already be escaped by the caller.
// resolves true on confirm, false on cancel / click outside / Escape
function confirmDialog({ title, html, confirmLabel = 'Confirmar', cancelLabel = 'Cancelar' }) {
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.className = 'modal center';
    modal.innerHTML = `
      <div class="dialog" role="dialog" aria-modal="true">
        <h2>${esc(title)}</h2>
        ${html}
        <button class="btn" data-ok>${esc(confirmLabel)}</button>
        <button class="btn ghost" data-cancel>${esc(cancelLabel)}</button>
      </div>`;

    const close = (result) => {
      document.removeEventListener('keydown', onKey);
      modal.remove();
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(false);
      if (e.key === 'Enter') close(true);
    };

    modal.onclick = (e) => { if (e.target === modal) close(false); };
    modal.querySelector('[data-ok]').onclick = () => close(true);
    modal.querySelector('[data-cancel]').onclick = () => close(false);
    document.addEventListener('keydown', onKey);

    document.body.appendChild(modal);
    modal.querySelector('[data-ok]').focus();
  });
}

async function act(type, payload) {
  const result = await window.api.action(type, payload);
  if (!result.ok) showToast(result.error);
}

async function updateSettings(patch) {
  settings = await window.api.patchSettings(patch);
  render();
}

function injectIcons() {
  document.querySelectorAll('[data-lips]').forEach(el => { el.innerHTML = LIPS_SVG; });
  lucide.createIcons();
}

const pendingMissionsCount = () =>
  room.missions.filter(m => m.to === myId() && m.status === 'pending').length;
const pendingDeliveriesCount = () =>
  room.purchases.filter(p => p.seller === myId() && p.status === 'pending').length;

// ---------- auto-update banner ----------
function renderUpdateBanner() {
  const banner = document.getElementById('update-banner');
  const { state, version, percent } = updateStatus;
  const visible = (state === 'downloading' || state === 'ready') && dismissedUpdateVersion !== version;

  banner.classList.toggle('hidden', !visible);
  if (!visible) return;

  if (state === 'downloading') {
    banner.innerHTML = `
      ${icon('download')}
      <div class="update-text">Baixando a versão ${esc(version)}...
        <div class="progress"><div style="width:${percent || 0}%"></div></div>
      </div>`;
  } else {
    banner.innerHTML = `
      ${icon('sparkles')}
      <div class="update-text">Versão ${esc(version)} pronta</div>
      <button class="btn small" id="update-install">Reiniciar</button>
      <button class="icon-btn" id="update-dismiss" title="Depois">${icon('x')}</button>`;
    document.getElementById('update-install').onclick = () => window.api.installUpdate();
    document.getElementById('update-dismiss').onclick = () => {
      dismissedUpdateVersion = version;
      renderUpdateBanner();
    };
  }
  lucide.createIcons();
}

function handleUpdateStatus(status) {
  updateStatus = status;
  renderUpdateBanner();

  // feedback only when the person asked for the check
  if (!manualUpdateCheck) return;
  if (status.state === 'none') showToast('Você já está na versão mais recente', 'info');
  else if (status.state === 'error') showToast('Não consegui verificar as atualizações');
  if (status.state === 'none' || status.state === 'error' || status.state === 'downloading' || status.state === 'ready') {
    manualUpdateCheck = false;
  }
}

// ---------- init ----------
async function init() {
  settings = await window.api.loadSettings();

  window.api.onUpdate((data) => { room = data; connectionError = null; render(); });
  window.api.onError((message) => { connectionError = message; showToast('Sem conexão: ' + message); render(); });

  window.api.onUpdateStatus(handleUpdateStatus);
  updateStatus = await window.api.getUpdateStatus();
  appVersion = await window.api.getVersion();
  renderUpdateBanner();

  if (settings.roomCode) await window.api.startSync();
  render();
}

// ---------- header ----------
function renderHeader() {
  document.body.classList.toggle('setup', !settings.roomCode);

  const ready = Boolean(settings.roomCode && room);
  const me = ready ? room.users[myId()] : null;
  document.getElementById('greeting').textContent = me ? `Olá, ${me.name}` : 'Bonzinho Bank';
  document.getElementById('avatar').textContent = me ? me.name.charAt(0).toUpperCase() : 'B';

  // the bell counts missions waiting for me + store orders waiting for me to deliver
  const pending = ready ? pendingMissionsCount() + pendingDeliveriesCount() : 0;
  const badge = document.getElementById('badge');
  badge.textContent = pending;
  badge.classList.toggle('show', pending > 0);

  const showTabs = ready && currentTab === 'account';
  topEl.classList.toggle('with-tabs', showTabs);
  document.getElementById('tabs').innerHTML = showTabs
    ? `<button class="tab ${accountTab === 'balance' ? 'active' : ''}" data-account-tab="balance">Saldo</button>
       <button class="tab ${accountTab === 'history' ? 'active' : ''}" data-account-tab="history">Histórico</button>`
    : '';
  document.querySelectorAll('[data-account-tab]').forEach(btn => {
    btn.onclick = () => { accountTab = btn.dataset.accountTab; render(); };
  });
}

// ---------- first access ----------
function renderSetup() {
  screen.innerHTML = `
    <div class="card">
      <h3>Primeiro acesso</h3>
      <input id="setup-name" placeholder="Seu nome" />
    </div>
    <div class="card">
      <h3>Você vai começar o espaço do casal</h3>
      <button class="btn" id="create-room">Criar nosso espaço</button>
    </div>
    <div class="card">
      <h3>Ou entre no espaço que a outra pessoa criou</h3>
      <input id="join-code" placeholder="Código do espaço" />
      <button class="btn ghost" id="join-room">Entrar com código</button>
    </div>
  `;

  const readName = () => {
    const name = document.getElementById('setup-name').value.trim();
    if (!name) showToast('Digite seu nome primeiro');
    return name;
  };

  document.getElementById('create-room').onclick = async () => {
    const name = readName();
    if (!name) return;
    const result = await window.api.createRoom(name);
    if (!result.ok) return showToast(result.error);
    settings = await window.api.loadSettings();
    render();
  };

  document.getElementById('join-room').onclick = async () => {
    const name = readName();
    const code = document.getElementById('join-code').value.trim();
    if (!name || !code) return;
    const result = await window.api.joinRoom(name, code);
    if (!result.ok) return showToast(result.error);
    settings = await window.api.loadSettings();
    render();
  };
}

function renderLoading() {
  screen.innerHTML = `
    <div class="card">
      <h3>Conectando...</h3>
      <p class="muted">${esc(connectionError) || 'Buscando os dados do espaço'}</p>
    </div>`;
}

// ---------- screens ----------
function renderBalance() {
  const me = room.users[myId()];
  const partner = room.users[partnerId()];

  const monthAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const earned = room.history
    .filter(h => h.to === myId() && h.amount > 0 && h.timestamp > monthAgo)
    .reduce((sum, h) => sum + h.amount, 0);

  const myMissions = room.missions.filter(m => m.to === myId());
  const done = myMissions.filter(m => m.status === 'done').length;
  const pending = myMissions.length - done;
  const progress = myMissions.length ? Math.round((done / myMissions.length) * 100) : 0;

  const storeCount = room.storeItems.filter(i => i.owner === partnerId()).length;

  screen.innerHTML = `
    <div class="hero-bg"></div>
    <section class="balance-card">
      <div class="balance-row">
        <div class="balance-value">${mask(fmt(me.points))} <small>pts</small></div>
        <button class="eye" id="toggle-eye">${icon(settings.hideValues ? 'eye-off' : 'eye')}</button>
      </div>
      <p class="muted">Ganhou <span class="positive">${mask(fmt(earned))} pts</span> nos últimos 30 dias</p>

      <div class="promo">
        <p>${pending > 0
      ? `Você tem <b>${pending} ${plural(pending, 'missão', 'missões')}</b> para cumprir`
      : 'Nenhuma missão pendente'}</p>
        <div class="progress"><div style="width:${progress}%"></div></div>
        <button class="btn" id="go-missions">Ver missões</button>
      </div>
    </section>

    <div class="pills">
      <div class="pill"><span class="dot">${esc(partner.name.charAt(0).toUpperCase())}</span>${mask(fmt(partner.points))} pts</div>
      <div class="pill"><span class="dot" data-lips></span>Devo ${fmt(iOwe())} · Me devem ${fmt(theyOweMe())} beijos</div>
    </div>

    <h2 class="section-title">Beijos</h2>
    <button class="link" id="go-kisses">Gerenciar →</button>
    <div class="grid2">
      <div class="mini-card">
        <div class="label">Eu devo para ${esc(partner.name)}</div>
        <div class="value ${valueClass(iOwe())}">${fmt(iOwe())} <small>${kissUnit(iOwe())}</small></div>
        <div class="label">definido por ${esc(partner.name)}</div>
      </div>
      <div class="mini-card">
        <div class="label">${esc(partner.name)} me deve</div>
        <div class="value ${valueClass(theyOweMe())}">${fmt(theyOweMe())} <small>${kissUnit(theyOweMe())}</small></div>
        <div class="label">definido por mim</div>
      </div>
    </div>

    <button class="banner" id="go-store">
      ${icon('shopping-bag')}
      <div>Loja de pontos bonzinhos
        <div class="tag">${storeCount} ${plural(storeCount, 'item disponível', 'itens disponíveis')}</div>
      </div>
    </button>
  `;

  document.getElementById('toggle-eye').onclick = () => updateSettings({ hideValues: !settings.hideValues });
  document.getElementById('go-missions').onclick = () => { currentTab = 'missions'; render(); };
  document.getElementById('go-kisses').onclick = () => { currentTab = 'kisses'; render(); };
  document.getElementById('go-store').onclick = () => { currentTab = 'store'; render(); };
}

function renderHistory() {
  screen.innerHTML = `
    <div class="hero-bg"></div>
    <section class="balance-card">
      ${room.history.map(h => `
        <div class="item">
          <div>${esc(h.text)}<div class="tag">${formatDate(h)}</div></div>
          <span class="${h.amount < 0 ? 'negative' : 'positive'}">${h.amount > 0 ? '+' : ''}${fmt(h.amount)} pts</span>
        </div>`).join('') || '<p class="muted">Nada por aqui ainda</p>'}
    </section>
  `;
}

function renderMissions() {
  const partner = room.users[partnerId()];
  const toDo = room.missions.filter(m => m.to === myId());
  const created = room.missions.filter(m => m.from === myId());

  screen.innerHTML = `
    <div class="card">
      <h3>Nova missão para ${esc(partner.name)}</h3>
      <input id="m-title" placeholder="Título da missão" />
      <input id="m-reward" type="number" min="1" placeholder="Recompensa (pontos)" />
      <button class="btn" id="m-create">Criar missão</button>
    </div>

    <h2 class="section-title">Minhas missões</h2>
    <div class="card">
      ${toDo.map(m => `
        <div class="item">
          <div>${esc(m.title)}<div class="tag">${fmt(m.reward)} pts</div></div>
          <span class="${m.status === 'done' ? 'positive' : 'tag'}">${m.status === 'done' ? 'Cumprida' : 'Aguardando'}</span>
        </div>`).join('') || '<p class="muted">Nenhuma missão</p>'}
    </div>

    <h2 class="section-title">Missões que eu criei</h2>
    <div class="card">
      ${created.map(m => `
        <div class="item">
          <div>${esc(m.title)}<div class="tag">${fmt(m.reward)} pts</div></div>
          ${m.status === 'pending'
      ? `<button class="btn small" data-done="${m.id}">Confirmar</button>`
      : '<span class="positive">Cumprida</span>'}
        </div>`).join('') || '<p class="muted">Nenhuma missão criada</p>'}
    </div>
  `;

  document.getElementById('m-create').onclick = () => {
    const title = document.getElementById('m-title').value.trim();
    const reward = parseInt(document.getElementById('m-reward').value, 10);
    if (!title || !reward) return;
    act('createMission', { from: myId(), to: partnerId(), title, reward });
  };

  screen.querySelectorAll('[data-done]').forEach(btn => {
    btn.onclick = () => act('confirmMission', { id: btn.dataset.done });
  });
}

function renderKisses() {
  const partner = room.users[partnerId()];
  const owedToMe = theyOweMe();

  screen.innerHTML = `
    <h2 class="section-title">Débito de beijos</h2>
    <p class="muted" style="margin:0 4px 14px">
      Cada um tem a sua própria dívida. Só quem recebe os beijos ajusta o quanto o outro deve.
      Valores negativos são beijos pagos adiantado.
    </p>
    <div class="grid2">
      <div class="mini-card">
        <div class="label">Eu devo para ${esc(partner.name)}</div>
        <div class="value ${valueClass(iOwe())}">${fmt(iOwe())} <small>${kissUnit(iOwe())}</small></div>
        <div class="label">Só ${esc(partner.name)} altera este valor</div>
      </div>
      <div class="mini-card">
        <div class="label">${esc(partner.name)} me deve</div>
        <div class="value ${valueClass(owedToMe)}">${fmt(owedToMe)} <small>${kissUnit(owedToMe)}</small></div>
        <div class="label">definido por mim</div>
      </div>
    </div>

    <div class="card">
      <h3>Ajustar o que ${esc(partner.name)} me deve</h3>
      <div class="chips">
        ${[1, 2, 5, 10].map(v => `<button class="chip" data-quick="${v}">${v}</button>`).join('')}
      </div>
      <input id="kiss-amount" type="number" min="1" step="1" value="${kissAmount}" />
      <div class="adjust-row">
        <button class="btn ghost" id="kiss-remove">${icon('minus')} Remover</button>
        <button class="btn" id="kiss-add">${icon('plus')} Adicionar</button>
      </div>
    </div>
  `;

  const amountInput = document.getElementById('kiss-amount');

  // keeps the chosen amount between re-renders (every sync update redraws the screen)
  amountInput.oninput = () => {
    const value = parseInt(amountInput.value, 10);
    if (value > 0) kissAmount = value;
  };

  screen.querySelectorAll('[data-quick]').forEach(chip => {
    chip.onclick = () => {
      kissAmount = parseInt(chip.dataset.quick, 10);
      amountInput.value = kissAmount;
    };
  });

  const readAmount = () => {
    const value = parseInt(amountInput.value, 10);
    if (!value || value <= 0) {
      showToast('Digite uma quantidade válida');
      return null;
    }
    kissAmount = value;
    return value;
  };

  document.getElementById('kiss-add').onclick = () => {
    const amount = readAmount();
    if (amount) act('changeKisses', { by: myId(), delta: amount });
  };
  document.getElementById('kiss-remove').onclick = () => {
    const amount = readAmount();
    if (amount) act('changeKisses', { by: myId(), delta: -amount });
  };
}

// newest first; anything still pending stays visible so no delivery gets lost
function visibleOrders(list, expanded) {
  if (expanded) return list;
  return list.filter((order, index) => index < ORDERS_PREVIEW_LIMIT || order.status === 'pending');
}

function ordersToggleButton(key, list) {
  const hidden = list.length - visibleOrders(list, false).length;
  if (hidden === 0) return '';
  return expandedLists[key]
    ? `<button class="toggle-btn" data-toggle="${key}">Mostrar menos ${icon('chevron-up')}</button>`
    : `<button class="toggle-btn" data-toggle="${key}">Ver anteriores (${hidden}) ${icon('chevron-down')}</button>`;
}

function renderStore() {
  const me = room.users[myId()];
  const partner = room.users[partnerId()];

  const partnerItems = room.storeItems.filter(i => i.owner === partnerId());
  const myItems = room.storeItems.filter(i => i.owner === myId());
  const myOrders = room.purchases.filter(p => p.buyer === myId());
  const toDeliver = room.purchases.filter(p => p.seller === myId());

  screen.innerHTML = `
    <div class="card">
      <h3>Meu saldo</h3>
      <div class="balance-value">${mask(fmt(me.points))} <small>pts</small></div>
    </div>

    <h2 class="section-title">Loja de ${esc(partner.name)}</h2>
    <div class="card">
      ${partnerItems.map(item => `
        <div class="item">
          <div>${esc(item.title)}<div class="tag">${fmt(item.price)} pts</div></div>
          <button class="btn small" data-buy="${item.id}" ${me.points < item.price ? 'disabled' : ''}>Comprar</button>
        </div>`).join('') || `<p class="muted">${esc(partner.name)} ainda não colocou nada na loja</p>`}
    </div>

    <h2 class="section-title">Meus pedidos</h2>
    <div class="card">
      ${visibleOrders(myOrders, expandedLists.myOrders).map(p => `
        <div class="item">
          <div>${esc(p.title)}<div class="tag">${fmt(p.price)} pts · ${formatDate(p)}</div></div>
          <span class="${p.status === 'delivered' ? 'positive' : 'tag'}">${p.status === 'delivered' ? 'Entregue' : 'Aguardando entrega'}</span>
        </div>`).join('') || '<p class="muted">Você ainda não comprou nada</p>'}
      ${ordersToggleButton('myOrders', myOrders)}
    </div>

    <h2 class="section-title">Pedidos para eu entregar</h2>
    <div class="card">
      ${visibleOrders(toDeliver, expandedLists.toDeliver).map(p => `
        <div class="item">
          <div>${esc(p.title)}<div class="tag">${esc(room.users[p.buyer].name)} · ${fmt(p.price)} pts · ${formatDate(p)}</div></div>
          ${p.status === 'pending'
      ? `<button class="btn small" data-deliver="${p.id}">Entregue</button>`
      : '<span class="positive">Entregue</span>'}
        </div>`).join('') || '<p class="muted">Nenhum pedido</p>'}
      ${ordersToggleButton('toDeliver', toDeliver)}
    </div>

    <h2 class="section-title">Minha loja</h2>
    <div class="card">
      <h3>Novo item para ${esc(partner.name)} comprar</h3>
      <input id="item-title" placeholder="Ex.: Massagem de 10 minutos" />
      <input id="item-price" type="number" min="1" placeholder="Preço (pontos)" />
      <button class="btn" id="item-add">Adicionar à minha loja</button>
    </div>
    <div class="card">
      ${myItems.map(item => `
        <div class="item">
          <div>${esc(item.title)}<div class="tag">${fmt(item.price)} pts</div></div>
          <button class="icon-btn" data-remove="${item.id}" title="Remover">${icon('trash-2')}</button>
        </div>`).join('') || '<p class="muted">Sua loja está vazia</p>'}
    </div>
  `;

  screen.querySelectorAll('[data-toggle]').forEach(btn => {
    btn.onclick = () => {
      const key = btn.dataset.toggle;
      expandedLists[key] = !expandedLists[key];
      render();
    };
  });

  screen.querySelectorAll('[data-buy]').forEach(btn => {
    btn.onclick = async () => {
      const item = room.storeItems.find(i => i.id === btn.dataset.buy);
      if (!item) return;

      const confirmed = await confirmDialog({
        title: 'Confirmar compra',
        html: `
          <div class="dialog-item">${esc(item.title)}</div>
          <div class="dialog-row"><span>Preço</span><b>${fmt(item.price)} pts</b></div>
          <div class="dialog-row"><span>Saldo depois</span><b>${mask(fmt(me.points - item.price))} pts</b></div>`,
        confirmLabel: 'Comprar'
      });
      if (!confirmed) return;

      act('buyItem', { id: item.id, buyer: myId() });
    };
  });

  screen.querySelectorAll('[data-deliver]').forEach(btn => {
    btn.onclick = () => act('deliverPurchase', { id: btn.dataset.deliver, by: myId() });
  });

  screen.querySelectorAll('[data-remove]').forEach(btn => {
    btn.onclick = () => act('removeStoreItem', { id: btn.dataset.remove, by: myId() });
  });

  document.getElementById('item-add').onclick = () => {
    const title = document.getElementById('item-title').value.trim();
    const price = parseInt(document.getElementById('item-price').value, 10);
    if (!title || !price || price <= 0) return showToast('Preencha o título e um preço válido');
    act('addStoreItem', { owner: myId(), title, price });
  };
}

// ---------- modals ----------
function openGiftModal() {
  if (!room) return;
  const partner = room.users[partnerId()];
  const modal = createModal(`
    <h2>Dar pontos para ${esc(partner.name)}</h2>
    <p class="muted">Os pontos são adicionados na conta dela(e), sem sair da sua.</p>
    <div class="chips">
      ${[5, 10, 25, 50].map(v => `<button class="chip" data-quick="${v}">${v}</button>`).join('')}
    </div>
    <input id="gift-amount" type="number" min="1" placeholder="Quantidade" />
    <input id="gift-reason" placeholder="Motivo (opcional)" />
    <button class="btn" id="gift-confirm">Adicionar pontos</button>
    <button class="btn ghost" id="gift-cancel">Cancelar</button>
  `);

  modal.querySelectorAll('[data-quick]').forEach(chip => {
    chip.onclick = () => { modal.querySelector('#gift-amount').value = chip.dataset.quick; };
  });
  modal.querySelector('#gift-cancel').onclick = () => modal.remove();
  modal.querySelector('#gift-confirm').onclick = async () => {
    const amount = parseInt(modal.querySelector('#gift-amount').value, 10);
    const reason = modal.querySelector('#gift-reason').value.trim();
    if (!amount || amount <= 0) return;
    modal.remove();
    await act('gift', { from: myId(), to: partnerId(), amount, reason });
  };
}

function openRoomModal() {
  if (!settings.roomCode) return;
  const modal = createModal(`
    <h2>Nosso espaço</h2>
    <p class="muted">Passe este código para a outra pessoa entrar pelo app dela.</p>
    <div class="code-box">${esc(settings.roomCode)}</div>
    <button class="btn" id="copy-code">Copiar código</button>
    <button class="btn ghost" id="check-update">Verificar atualizações</button>
    <button class="btn ghost" id="leave-room">Sair deste espaço</button>
    <button class="btn ghost" id="close-modal">Fechar</button>
    <p class="tag" style="text-align:center;margin-top:14px">Versão ${esc(appVersion || '—')}</p>
  `);

  modal.querySelector('#copy-code').onclick = () => {
    navigator.clipboard.writeText(settings.roomCode);
    showToast('Código copiado', 'info');
  };
  modal.querySelector('#close-modal').onclick = () => modal.remove();
  modal.querySelector('#check-update').onclick = async () => {
    manualUpdateCheck = true;
    const result = await window.api.checkForUpdates();
    if (result.dev) {
      manualUpdateCheck = false;
      showToast('Atualizações só funcionam no app instalado', 'info');
    }
  };
  modal.querySelector('#leave-room').onclick = async () => {
    const confirmed = await confirmDialog({
      title: 'Sair deste espaço?',
      html: '<p class="muted">Você sai só neste dispositivo. Os dados continuam salvos na nuvem e dá para voltar com o código.</p>',
      confirmLabel: 'Sair'
    });
    if (!confirmed) return;

    await window.api.leaveRoom();
    settings = await window.api.loadSettings();
    room = null;
    currentTab = 'account';
    modal.remove();
    render();
  };
}

// ---------- router ----------
function render() {
  renderHeader();
  screen.classList.toggle('pad-top', currentTab !== 'account' || !room);

  if (!settings.roomCode) renderSetup();
  else if (!room) renderLoading();
  else if (currentTab === 'account') (accountTab === 'balance' ? renderBalance : renderHistory)();
  else if (currentTab === 'missions') renderMissions();
  else if (currentTab === 'kisses') renderKisses();
  else if (currentTab === 'store') renderStore();

  document.querySelectorAll('.bottom [data-tab]').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === currentTab));

  injectIcons();
}

document.querySelectorAll('.bottom [data-tab]').forEach(b => {
  b.onclick = () => { currentTab = b.dataset.tab; render(); };
});
document.getElementById('fab').onclick = openGiftModal;
document.getElementById('room-btn').onclick = openRoomModal;
document.getElementById('bell').onclick = () => {
  if (!room) return;
  // missions first; if there are none but there are store orders to deliver, go to the store
  currentTab = pendingMissionsCount() === 0 && pendingDeliveriesCount() > 0 ? 'store' : 'missions';
  render();
};

// our own title bar (the native one is removed)
document.getElementById('win-min').onclick = () => window.api.minimizeWindow();
document.getElementById('win-close').onclick = () => window.api.closeWindow();

init();