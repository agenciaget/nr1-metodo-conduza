// Teste A/B de páginas (Conduza) — roda na borda da Vercel, antes da página ser entregue.
//
//   /t/<slug>  → sorteia a variante (pesos vindos do dashboard), grava o cookie cz_ab_<slug>
//                e entrega o destino por REWRITE (a URL no navegador continua /t/<slug>).
//                Sem piscar versão errada: o sorteio acontece no servidor.
//   /aep-a, /aep-b → páginas internas do teste; abertas direto voltam para /aep
//                (só /t/aep conta no teste). ?ver=1 libera a visualização, sem contar.
//
// Nada aqui toca em /aep nem nas outras páginas: o matcher só pega as rotas acima.

export const config = { matcher: ["/t/:slug*", "/aep-a", "/aep-b"] };

const CONFIG_URL = "https://dashboard.conduzaocupacional.com.br/api/ab/config";
const TTL_MS = 20_000; // cache em memória da instância
const TRENTA_DIAS = 60 * 60 * 24 * 30;

// Se o dashboard estiver fora do ar e não houver cópia em memória: todo mundo vê a A, sem cookie.
const RESERVA = { tests: [{ slug: "aep", status: "ativo", variants: [{ k: "A", d: "/aep-a", w: 100 }] }], reserva: true };

let cache = { em: 0, dados: null };

async function lerConfig() {
  if (cache.dados && Date.now() - cache.em < TTL_MS) return cache.dados;
  try {
    const r = await fetch(CONFIG_URL, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const j = await r.json();
      if (j && Array.isArray(j.tests)) {
        cache = { em: Date.now(), dados: j };
        return j;
      }
    }
  } catch (e) {}
  return cache.dados || RESERVA;
}

function idCurto() {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => (x % 36).toString(36)).join("");
}

function sorteia(variantes) {
  const total = variantes.reduce((s, v) => s + v.w, 0);
  const n = new Uint32Array(1);
  crypto.getRandomValues(n);
  let r = (n[0] / 4294967296) * total;
  for (const v of variantes) {
    if (r < v.w) return v;
    r -= v.w;
  }
  return variantes[variantes.length - 1];
}

function lerCookie(req, nome) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + nome + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}

function reescreve(req, destino, cookie) {
  const alvo = new URL(destino, req.url);
  const origem = new URL(req.url);
  origem.searchParams.forEach((v, k) => alvo.searchParams.set(k, v)); // mantém utm_*, fbclid etc.
  const h = new Headers({ "x-middleware-rewrite": alvo.toString(), "cache-control": "private, no-store" });
  if (cookie) h.append("set-cookie", cookie);
  return new Response(null, { headers: h });
}

function redireciona(req, caminho) {
  const alvo = new URL(caminho, req.url);
  new URL(req.url).searchParams.forEach((v, k) => alvo.searchParams.set(k, v));
  return new Response(null, { status: 307, headers: { location: alvo.toString(), "cache-control": "private, no-store" } });
}

async function principal(req) {
  const url = new URL(req.url);
  const caminho = url.pathname.replace(/\/+$/, "");

  // páginas internas do teste: só pelo /t/<slug>
  if (caminho === "/aep-a" || caminho === "/aep-b") {
    if (url.searchParams.get("ver") === "1") return new Response(null, { headers: { "x-middleware-next": "1" } });
    return redireciona(req, "/aep");
  }

  const m = caminho.match(/^\/t\/([a-z0-9-]+)$/);
  if (!m) return redireciona(req, "/");
  const slug = m[1];

  const cfg = await lerConfig();
  const teste = cfg.tests.find((t) => t.slug === slug);
  if (!teste) return redireciona(req, "/");

  const variantes = (teste.variants || []).filter((v) => v.d);
  if (!variantes.length) return redireciona(req, "/");

  // teste pausado/encerrado: todo mundo vai para a variante vencedora (ou a A); não conta nada
  if (teste.status !== "ativo") {
    const fixa = variantes.find((v) => v.k === teste.vencedor) || variantes[0];
    // apaga o cookie antigo para a página não contar mais nada
    return reescreve(req, fixa.d, `cz_ab_${slug}=; Max-Age=0; Path=/; SameSite=Lax; Secure`);
  }

  const ativas = variantes.filter((v) => v.w > 0);
  const nome = "cz_ab_" + slug;
  const atual = lerCookie(req, nome);
  if (atual) {
    const [k, vid] = atual.split(".");
    const v = variantes.find((x) => x.k === k);
    if (v && vid && vid.length >= 6) return reescreve(req, v.d, null); // mesma pessoa, mesma versão
  }

  if (!ativas.length) return reescreve(req, variantes[0].d, null);
  const escolhida = sorteia(ativas);
  // reserva (dashboard fora do ar): entrega a A sem gravar cookie, para não "prender" ninguém
  const cookie = cfg.reserva
    ? null
    : `${nome}=${encodeURIComponent(escolhida.k + "." + idCurto())}; Max-Age=${TRENTA_DIAS}; Path=/; SameSite=Lax; Secure`;
  return reescreve(req, escolhida.d, cookie);
}

// Rede de segurança: qualquer erro inesperado entrega a versão A (sem cookie) em vez de uma página de erro.
export default async function middleware(req) {
  try {
    return await principal(req);
  } catch (e) {
    try {
      const caminho = new URL(req.url).pathname.replace(/\/+$/, "");
      if (caminho === "/aep-a" || caminho === "/aep-b") return new Response(null, { headers: { "x-middleware-next": "1" } });
      if (caminho === "/t/aep") return reescreve(req, "/aep-a", null);
    } catch (e2) {}
    return new Response(null, { status: 307, headers: { location: "/aep", "cache-control": "private, no-store" } });
  }
}
