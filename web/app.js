const messages = {
  pt: {
    skip: "Pular para o conteúdo",
    language: "Idioma",
    title: "Explore a demo",
    description:
      "Explore a loja e execute cenários sintéticos do motor antifraude.",
    login: "Entrar com conta sintética",
    start: "Iniciar sessão",
    resume: "Retomar sessão",
    logout: "Sair",
    session: "Sua sessão",
    reset: "Restaurar dados de teste",
    catalog: "Catálogo",
    cart: "Carrinho",
    scenarioLabel: "Cenário",
    scenario: "Idempotência da avaliação",
    scenarioHelp:
      "O cenário envia cinco solicitações iguais e repete a chave com um conteúdo diferente.",
    governance: "Governança de políticas",
    governanceHelp:
      "Veja três papéis sintéticos alterar e publicar uma política em um ambiente isolado.",
    governanceAudit: "Trilha de auditoria",
    governanceThreshold: "Limiar de recusa",
    governanceSelfApproval: "Autoaprovação bloqueada",
    governanceBefore: "Versão mantida pela avaliação pendente",
    governanceAfter: "Versão usada pela nova avaliação",
    author: "Autor",
    approver: "Aprovador",
    publisher: "Publicador",
    CREATED: "Criou a proposta",
    EDITED: "Alterou o limiar",
    SUBMITTED: "Enviou para revisão",
    APPROVED: "Aprovou a proposta",
    PUBLISHED: "Publicou a revisão",
    disputeFeedback: "Feedback de disputa",
    disputeHelp:
      "Acompanhe uma disputa sintética de uma avaliação aprovada e veja quando ela passa a contar como fraude confirmada.",
    disputeMetrics: "Feedback por etapa",
    disputeBaseline: "Antes",
    disputeOpened: "Aberta",
    disputeConfirmed: "Confirmada",
    disputeDecision: "Aprovação original preservada",
    disputes: "Disputas",
    lostDisputes: "Disputas perdidas",
    labeled: "Avaliações com desfecho confirmado",
    falseNegatives: "Falsos negativos",
    comparison: "Comparação de políticas A/B",
    comparisonHelp:
      "Compare duas políticas sintéticas na mesma amostra. Ajuste o limiar de recusa de B.",
    declineThreshold: "Limiar de recusa de B",
    measure: "Métrica",
    reasons: "Motivos agregados",
    distribution: "Distribuição por pontuação",
    score: "Pontuação",
    fraudA: "A fraude",
    legitimateA: "A legítimo",
    fraudB: "B fraude",
    legitimateB: "B legítimo",
    sample: "casos sintéticos",
    seed: "seed",
    approved: "Aprovações",
    reviewed: "Revisões",
    declined: "Recusas",
    tp: "Fraudes recusadas",
    fp: "Legítimos recusados",
    tn: "Legítimos aprovados",
    fn: "Fraudes aprovadas",
    falsePositiveRate: "Taxa de falsos positivos",
    falseNegativeRate: "Taxa de falsos negativos",
    precision: "Precisão",
    recall: "Sensibilidade",
    coverage: "Cobertura binária",
    retryConflict:
      "O conteúdo desta execução mudou. Escolha o cenário e tente novamente.",
    run: "Executar cenário",
    attempts: "Tentativas",
    add: "Adicionar",
    remove: "Remover",
    empty: "Seu carrinho está vazio.",
    passed: "Cenário aprovado",
    failed: "Cenário falhou",
    expired: "Prazo da execução encerrado",
    sessionExpired: "A sessão expirou. Abra uma nova sessão para continuar.",
    loading: "Preparando a sessão…",
    running: "Executando o cenário…",
    authenticated: "Conta sintética autenticada.",
    generation: "Geração",
    expires: "Válida até",
    ready: "Sessão pronta.",
    working: "Atualizando…",
    resetConfirm: "Restaurar o catálogo e esvaziar o carrinho desta sessão?",
    signInAgain: "Sua autenticação venceu. Entre novamente para retomar.",
    unavailable: "Serviço indisponível. Tente novamente.",
    quota: "Limite de execuções atingido nesta sessão.",
    oneRun: "Já existe uma execução ativa.",
    sessionLimit: "Esta conta atingiu seu limite de sessões ativas.",
    sessionCapacity: "Todas as vagas de sessão estão ocupadas.",
    sessionRate:
      "Limite de novas sessões atingido. Tente novamente mais tarde.",
    resetRate: "Aguarde um minuto entre solicitações de restauração.",
    resetQuota: "Esta sessão atingiu o limite de três restaurações.",
    noResponse: "Sem resposta",
    accepted: "Recibos válidos",
    distinct: "Avaliações distintas",
  },
  en: {
    skip: "Skip to content",
    language: "Language",
    title: "Explore the demo",
    description: "Browse the store and run synthetic fraud scenarios.",
    login: "Sign in with a synthetic account",
    start: "Start session",
    resume: "Resume session",
    logout: "Sign out",
    session: "Your session",
    reset: "Restore test data",
    catalog: "Catalog",
    cart: "Cart",
    scenarioLabel: "Scenario",
    scenario: "Assessment idempotency",
    scenarioHelp:
      "The scenario submits five identical requests and reuses the key with a different payload.",
    governance: "Policy governance",
    governanceHelp:
      "See three synthetic roles change and publish a policy in an isolated environment.",
    governanceAudit: "Audit trail",
    governanceThreshold: "Decline threshold",
    governanceSelfApproval: "Self-approval blocked",
    governanceBefore: "Version kept by the pending assessment",
    governanceAfter: "Version used by the new assessment",
    author: "Author",
    approver: "Approver",
    publisher: "Publisher",
    CREATED: "Created the proposal",
    EDITED: "Changed the threshold",
    SUBMITTED: "Submitted for review",
    APPROVED: "Approved the proposal",
    PUBLISHED: "Published the revision",
    disputeFeedback: "Dispute feedback",
    disputeHelp:
      "Follow a synthetic dispute for an approved assessment and see when it counts as confirmed fraud.",
    disputeMetrics: "Feedback by stage",
    disputeBaseline: "Before",
    disputeOpened: "Opened",
    disputeConfirmed: "Confirmed",
    disputeDecision: "Original approval preserved",
    disputes: "Disputes",
    lostDisputes: "Disputes lost",
    labeled: "Assessments with a confirmed outcome",
    falseNegatives: "False negatives",
    comparison: "A/B policy comparison",
    comparisonHelp:
      "Compare two synthetic policies on the same sample. Adjust policy B’s decline threshold.",
    declineThreshold: "Policy B decline threshold",
    measure: "Metric",
    reasons: "Aggregate reasons",
    distribution: "Score distribution",
    score: "Score",
    fraudA: "A fraud",
    legitimateA: "A legitimate",
    fraudB: "B fraud",
    legitimateB: "B legitimate",
    sample: "synthetic cases",
    seed: "seed",
    approved: "Approved",
    reviewed: "In review",
    declined: "Declined",
    tp: "Fraud declined",
    fp: "Legitimate declined",
    tn: "Legitimate approved",
    fn: "Fraud approved",
    falsePositiveRate: "False positive rate",
    falseNegativeRate: "False negative rate",
    precision: "Precision",
    recall: "Recall",
    coverage: "Binary coverage",
    retryConflict: "This run's input changed. Choose a scenario and try again.",
    run: "Run scenario",
    attempts: "Attempts",
    add: "Add",
    remove: "Remove",
    empty: "Your cart is empty.",
    passed: "Scenario passed",
    failed: "Scenario failed",
    expired: "Run deadline reached",
    sessionExpired: "The session expired. Open a new session to continue.",
    loading: "Preparing the session…",
    running: "Running the scenario…",
    authenticated: "Signed in with a synthetic account.",
    generation: "Generation",
    expires: "Expires at",
    ready: "Session ready.",
    working: "Updating…",
    resetConfirm: "Restore this session’s catalog and empty its cart?",
    signInAgain: "Your sign-in expired. Sign in again to resume.",
    unavailable: "Service unavailable. Try again.",
    quota: "This session has reached its run limit.",
    oneRun: "A run is already active.",
    sessionLimit: "This account has reached its active session limit.",
    sessionCapacity: "All session slots are occupied.",
    sessionRate: "New session limit reached. Try again later.",
    resetRate: "Wait one minute between reset requests.",
    resetQuota: "This session has reached its three-reset limit.",
    noResponse: "No response",
    accepted: "Valid receipts",
    distinct: "Distinct assessments",
  },
};
const $ = (selector) => document.querySelector(selector);
const language = $("#language");
const scenario = $("#scenario");
const declineThreshold = $("#decline-threshold");
const comparisonScenario = "D09_POLICY_COMPARISON";
const governanceScenario = "D08_POLICY_GOVERNANCE";
const disputeScenario = "D11_DISPUTE_FEEDBACK";
language.value = localStorage.getItem("demo-language") === "en" ? "en" : "pt";
const t = () => messages[language.value];
let loggedIn = false;
let session;
let catalog = [];
let cart = [];
let lastRun;
let pendingRun;
let pendingReset;
let busy = false;
let status = "";
let problem = "";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const savedSession = () => sessionStorage.getItem("demo-session-id");
const path = () => "/v1/sessions/" + session.sessionId;

async function call(url, { method = "GET", data, key, grant } = {}) {
  const headers = new Headers();
  if (data !== undefined) headers.set("Content-Type", "application/json");
  if (key) headers.set("Idempotency-Key", key);
  if (grant) headers.set("X-Demo-Grant", grant);
  const result = await fetch(url, {
    method,
    headers,
    body: data === undefined ? undefined : JSON.stringify(data),
    cache: "no-store",
  });
  if (result.status === 204) return;
  const value = await result.json();
  if (!result.ok)
    throw Object.assign(new Error(value.code), { status: result.status });
  const expiry = result.headers.get("X-Demo-Session-Expires-At");
  if (expiry && session && expiry > session.expiresAt)
    session.expiresAt = expiry;
  return value;
}

async function grant() {
  return (await call(path() + "/grant", { method: "POST" })).grant;
}
async function refresh() {
  const key = await grant();
  const [items, basket] = await Promise.all([
    call(path() + "/catalog", { grant: key }),
    call(path() + "/cart", { grant: key }),
  ]);
  catalog = items.items;
  cart = basket.items;
}

function text(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

function renderGovernance(governance) {
  $("#governance-result").hidden = !governance;
  if (!governance) return;
  const { threshold, selfApprovalStatus, pinned, history } = governance;
  $("#governance-threshold").textContent =
    `${t().governanceThreshold} · ${threshold.before} → ${threshold.after}`;
  $("#governance-self-approval").textContent =
    `${t().governanceSelfApproval} (${selfApprovalStatus})`;
  $("#governance-before").replaceChildren(
    `${t().governanceBefore} · `,
    text("code", pinned.before),
  );
  $("#governance-after").replaceChildren(
    `${t().governanceAfter} · `,
    text("code", pinned.after),
  );
  const time = new Intl.DateTimeFormat(document.documentElement.lang, {
    timeStyle: "medium",
  });
  $("#governance-history").replaceChildren(
    ...history.map(({ actor, action, at }) =>
      text(
        "li",
        `${t()[actor]} · ${t()[action]} · ${time.format(new Date(at))}`,
      ),
    ),
  );
}

function renderDispute(feedback) {
  $("#dispute-result").hidden = !feedback;
  if (!feedback) return;
  $("#dispute-decision").textContent =
    `${t().disputeDecision} (v${feedback.decision.version})`;
  $("#dispute-rows").replaceChildren(
    ...["disputes", "lostDisputes", "labeled", "falseNegatives"].map(
      (metric) => {
        const row = text("tr", "");
        const heading = text("th", t()[metric]);
        heading.scope = "row";
        row.append(
          heading,
          ...feedback.snapshots.map((stage) =>
            text(
              "td",
              metric === "labeled"
                ? `${stage.labeled}/${stage.matureAssessments}`
                : stage[metric],
            ),
          ),
        );
        return row;
      },
    ),
  );
}

function renderComparison(comparison) {
  $("#comparison-result").hidden = !comparison;
  $("#comparison-reasons").hidden = !comparison;
  $("#comparison-distribution").hidden = !comparison;
  if (!comparison) return;
  const { a, b, size, seed } = comparison;
  const percent = new Intl.NumberFormat(document.documentElement.lang, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const rate = (part, total) =>
    total ? `${percent.format(part / total)} (${part}/${total})` : "—";
  function values({ counts, confusionMatrix: { tp, fp, tn, fn } }) {
    return [
      counts.APPROVE,
      counts.REVIEW,
      counts.DECLINE,
      tp,
      fp,
      tn,
      fn,
      rate(fp, fp + tn),
      rate(fn, fn + tp),
      rate(tp, tp + fp),
      rate(tp, tp + fn),
      rate(tp + fp + tn + fn, size),
    ];
  }
  const labels = [
    "approved",
    "reviewed",
    "declined",
    "tp",
    "fp",
    "tn",
    "fn",
    "falsePositiveRate",
    "falseNegativeRate",
    "precision",
    "recall",
    "coverage",
  ];
  const before = values(a);
  const after = values(b);
  $("#comparison-caption").textContent =
    `${size} ${t().sample} · ${t().seed} ${seed} · ${t().declineThreshold} ${lastRun.declineThreshold}`;
  $("#comparison-metrics").replaceChildren(
    ...labels.map((label, index) => {
      const row = text("tr", "");
      const name = text("th", t()[label]);
      name.scope = "row";
      row.append(name, text("td", before[index]), text("td", after[index]));
      return row;
    }),
  );
  $("#reason-list").replaceChildren(
    ...[a, b].map((policy, index) =>
      text(
        "li",
        `${index === 0 ? "A" : "B"} · ${policy.reasons.map(({ reason, count }) => `${reason} (${count})`).join(", ")}`,
      ),
    ),
  );
  $("#distribution-rows").replaceChildren(
    ...a.distribution.map((bin, index) => {
      const candidate = b.distribution[index];
      const row = text("tr", "");
      const range = text("th", `${bin.from}–${bin.to}`);
      range.scope = "row";
      row.append(
        range,
        ...[
          bin.fraud,
          bin.legitimate,
          candidate.fraud,
          candidate.legitimate,
        ].map((count) => text("td", count)),
      );
      return row;
    }),
  );
}
const formatTime = (time) =>
  new Intl.DateTimeFormat(document.documentElement.lang, {
    hour: "numeric",
    minute: "numeric",
  }).format(new Date(time));
const label = (item) => (language.value === "pt" ? item.name : item.nameEn);

function render() {
  document.documentElement.lang = language.value === "en" ? "en" : "pt-BR";
  for (const el of document.querySelectorAll("[data-copy]"))
    el.textContent = t()[el.dataset.copy];
  $("#login").hidden = loggedIn;
  $("#logout").hidden = !loggedIn;
  $("#start").disabled = !loggedIn || busy || session?.state === "READY";
  $("#start").textContent = savedSession() ? t().resume : t().start;
  $("#workspace").hidden = !loggedIn || session?.state !== "READY";
  $("#status").textContent = t()[status] ?? "";
  $("#error").textContent = t()[problem] ?? "";
  const canWrite = session?.role === "participant";
  $("#run").disabled = busy || !canWrite;
  scenario.disabled = busy;
  declineThreshold.disabled = busy;
  const comparing = scenario.value === comparisonScenario;
  $("#threshold-control").hidden = !comparing;
  $("#scenario-help").textContent = comparing
    ? t().comparisonHelp
    : scenario.value === governanceScenario
      ? t().governanceHelp
      : scenario.value === disputeScenario
        ? t().disputeHelp
        : t().scenarioHelp;
  $("#reset").disabled = busy || !canWrite;
  if (session?.state !== "READY") return;

  $("#generation").textContent =
    t().generation +
    " " +
    session.generation +
    " · " +
    t().expires +
    " " +
    formatTime(session.expiresAt);
  const money = new Intl.NumberFormat(document.documentElement.lang, {
    style: "currency",
    currency: "BRL",
  });
  $("#catalog").replaceChildren(
    ...catalog.map((item) => {
      const row = text("li", "");
      const button = text("button", t().add);
      button.type = "button";
      button.disabled =
        busy ||
        !canWrite ||
        item.available <=
          (cart.find((line) => line.id === item.id)?.quantity ?? 0);
      button.setAttribute("aria-label", t().add + " " + label(item));
      button.addEventListener("click", () =>
        updateItem(
          item,
          (cart.find((line) => line.id === item.id)?.quantity ?? 0) + 1,
        ),
      );
      row.append(
        text("span", label(item) + " · " + money.format(item.unitMinor / 100)),
        button,
      );
      return row;
    }),
  );
  $("#cart").replaceChildren(
    ...(cart.length
      ? cart.map((item) => {
          const row = text("li", item.quantity + " × " + label(item) + " ");
          const button = text("button", t().remove);
          button.type = "button";
          button.disabled = busy || !canWrite;
          button.setAttribute("aria-label", t().remove + " " + label(item));
          button.addEventListener("click", () => updateItem(item, 0));
          row.append(button);
          return row;
        })
      : [text("li", t().empty)]),
  );
  $("#observations").setAttribute("aria-label", t().attempts);
  const metrics = lastRun?.result?.metrics;
  const outcome =
    { PASSED: t().passed, FAILED: t().failed, EXPIRED: t().expired }[
      lastRun?.status
    ] ?? "";
  $("#run-result").textContent = metrics
    ? outcome +
      " · " +
      t().accepted +
      " " +
      metrics.matchingReceipts +
      " · " +
      t().distinct +
      " " +
      metrics.distinctAssessments
    : outcome;
  renderComparison(lastRun?.result?.comparison);
  renderGovernance(lastRun?.result?.governance);
  renderDispute(lastRun?.result?.feedback);
  $("#observations").replaceChildren(
    ...(lastRun?.result?.timeline ?? []).map((event) =>
      text(
        "li",
        (event.httpStatus ?? t().noResponse) + " · " + event.durationMs + " ms",
      ),
    ),
  );
}

function handle(error) {
  if (error.status === 401) {
    loggedIn = false;
    session = undefined;
    status = "";
    problem = "signInAgain";
  } else if (error.message === "SESSION_EXPIRED") {
    session = undefined;
    sessionStorage.removeItem("demo-session-id");
    sessionStorage.removeItem("demo-create-key");
    status = "";
    problem = "sessionExpired";
  } else {
    status = "";
    if (error.message === "RUN_CONFLICT") pendingRun = undefined;
    problem =
      {
        RUN_QUOTA_EXCEEDED: "quota",
        RUN_IN_PROGRESS: "oneRun",
        RUN_CONFLICT: "retryConflict",
        SESSION_LIMIT: "sessionLimit",
        SESSION_CAPACITY: "sessionCapacity",
        SESSION_RATE_LIMIT: "sessionRate",
        RESET_RATE_LIMIT: "resetRate",
        RESET_QUOTA_EXCEEDED: "resetQuota",
      }[error.message] ?? "unavailable";
  }
}

async function perform(action, progress) {
  if (busy) return;
  const focused = document.activeElement;
  busy = true;
  problem = "";
  status = progress;
  render();
  try {
    await action();
    status = "ready";
  } catch (error) {
    handle(error);
  } finally {
    busy = false;
    render();
    if (focused?.id === "start" && session?.state === "READY")
      $("#session-label").focus();
  }
}

async function waitReady(value, reset) {
  const limit = Date.now() + 25_000;
  while (value.state !== "READY") {
    if (value.state === "EXPIRED") throw new Error("SESSION_EXPIRED");
    if (Date.now() >= limit) throw new Error("SESSION_UNAVAILABLE");
    if (reset && value.state === "RESET_FAILED") {
      await call("/v1/sessions/" + value.sessionId + "/reset", {
        method: "POST",
        data: reset,
      });
    }
    await pause(300);
    value = await call("/v1/sessions/" + value.sessionId);
  }
  return value;
}
async function open() {
  const id = savedSession();
  let found;
  if (id) {
    try {
      found = await call("/v1/sessions/" + id);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  if (found?.state === "EXPIRED") found = undefined;
  const key = sessionStorage.getItem("demo-create-key") ?? crypto.randomUUID();
  if (!found) {
    pendingReset = undefined;
    pendingRun = undefined;
    lastRun = undefined;
    if (id) sessionStorage.removeItem("demo-create-key");
    const createKey = id ? crypto.randomUUID() : key;
    sessionStorage.setItem("demo-create-key", createKey);
    found = await call("/v1/sessions", { method: "POST", key: createKey });
  }
  sessionStorage.setItem("demo-session-id", found.sessionId);
  session = await waitReady(found, pendingReset);
  pendingReset = undefined;
  await refresh();
}
function updateItem(item, quantity) {
  void perform(async () => {
    const result = await call(path() + "/cart/items/" + item.id, {
      method: "PUT",
      grant: await grant(),
      data: { quantity },
    });
    cart = result.items;
  }, "working");
}

language.addEventListener("change", () => {
  localStorage.setItem("demo-language", language.value);
  render();
});
scenario.addEventListener("change", () => {
  lastRun = undefined;
  render();
});
declineThreshold.addEventListener("input", () => {
  $("#threshold-value").value = declineThreshold.value;
});
$("#start").addEventListener("click", () => void perform(open, "loading"));
$("#reset").addEventListener("click", () => {
  if (!window.confirm(t().resetConfirm)) return;
  void perform(async () => {
    pendingReset ??= {
      resetId: crypto.randomUUID(),
      expectedGeneration: session.generation,
    };
    session = await call(path() + "/reset", {
      method: "POST",
      data: pendingReset,
    });
    session = await waitReady(session, pendingReset);
    pendingReset = undefined;
    pendingRun = undefined;
    lastRun = undefined;
    await refresh();
  }, "loading");
});
$("#run").addEventListener(
  "click",
  () =>
    void perform(async () => {
      const data = { scenarioId: scenario.value };
      if (scenario.value === comparisonScenario)
        data.declineThreshold = Number(declineThreshold.value);
      const signature = JSON.stringify(data);
      if (pendingRun?.signature !== signature)
        pendingRun = { key: crypto.randomUUID(), signature };
      const access = await grant();
      lastRun = await call(path() + "/runs", {
        method: "POST",
        key: pendingRun.key,
        grant: access,
        data,
      });
      while (lastRun.status === "RUNNING") {
        await pause(300);
        lastRun = await call(path() + "/runs/" + lastRun.runId, {
          grant: access,
        });
      }
      pendingRun = undefined;
    }, "running"),
);
$("#logout").addEventListener("click", async () => {
  try {
    await call("/oidc/logout", { method: "POST" });
    loggedIn = false;
    session = undefined;
    lastRun = undefined;
    pendingRun = undefined;
    pendingReset = undefined;
    problem = "";
    status = "";
  } catch (error) {
    handle(error);
  }
  render();
});
render();
try {
  loggedIn = (await call("/oidc/session")).authenticated;
  if (loggedIn) status = "authenticated";
} catch (error) {
  handle(error);
}
render();
