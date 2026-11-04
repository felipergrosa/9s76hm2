import axios from "axios";
import { ScraperResult, MultiValue } from "../../models/LeadScraperJob";
import logger from "../../utils/logger";
import { toArray, resolveMaxResults } from "./ScraperFilterUtils";

// Discovery: Brasil.io socios-brasil (keyword/uf, requer BRASILIO_TOKEN)
//          ou Fichário busca-avancada (CNAE + UF + cidade, filtros server-side)
//          ou minhareceita.org/?uf&cnae_fiscal (CNAE, sem auth, retorna registros completos)
//          ou Fichário /busca?q= (keyword sem BRASILIO_TOKEN — casa só prefixo do nome)
// Enrichment: cascata [Fichário se FICHARIO_API_KEY] → OpenCNPJ → minhareceita.org → BrasilAPI

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const UA = { "User-Agent": "Whaticket/1.0" };
const RATE_LIMIT = "RATE_LIMIT";

// Fichário (cnpj.genesisinnovation.io) — grátis: 60 req/min e 3.000/dia POR IP
// (compartilhado entre todas as companies). Plus: Bearer fch_live_… (30k/dia).
const FICHARIO_BASE = "https://cnpj.genesisinnovation.io/api/v1";
const ficharioHeaders = (): Record<string, string> => {
  const key = process.env.FICHARIO_API_KEY;
  return key ? { ...UA, Authorization: `Bearer ${key}` } : UA;
};
const FICHARIO_PAGE_DELAY = 1100; // ~55 req/min — abaixo do limite grátis

// campo interno para filtro de CNAE secundário; removido antes de ir para results
type EnrichedLead = ScraperResult & { _cnaesSec?: string[] };

export interface CnpjDiscoveryFilters {
  keyword?: string;        // text search in razao_social (brasil.io)
  cnae?: MultiValue;           // post-filter: 7-digit CNAE code
  naturezaJuridica?: MultiValue; // post-filter: e.g. "206-2"
  situacao?: MultiValue;       // post-filter: ATIVA | SUSPENSA | INAPTA | BAIXADA
  porte?: MultiValue;          // post-filter: MEI | MICRO EMPRESA | EPP | DEMAIS
  capitalSocialMin?: number;   // post-filter: capital social mínimo em R$
  excludeMei?: boolean;        // post-filter: excluir MEI / Empresário Individual
  dataAberturaMin?: string;    // post-filter: YYYY-MM-DD — abertas a partir de
  dataAberturaMax?: string;    // post-filter: YYYY-MM-DD — abertas até
  uf?: MultiValue;
  municipio?: MultiValue;      // post-filter: city name
  temTelefone?: boolean;
  temEmail?: boolean;
  maxResults?: number;
  seedCnpj?: string;           // "parecidos com" — ver applySeedCnpj
  // discovery CNAE-only: força minhareceita mesmo com BRASILIO_TOKEN — a API
  // do Brasil.io não filtra por CNAE no request, varreria a UF inteira
  forceMinhaReceita?: boolean;
}

// comparação de texto sem acento e case-insensitive ("São Paulo" casa "SAO PAULO")
const norm = (s: string) =>
  s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toUpperCase();

// dataAbertura pode vir "YYYY-MM-DD" (Receita) ou "DD/MM/YYYY" — normaliza
// para ISO p/ permitir comparação lexicográfica
const toIsoDate = (v?: string): string => {
  const s = String(v || "").trim();
  const br = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (br) return `${br[3]}-${br[2]}-${br[1]}`;
  const compact = s.match(/^(\d{4})(\d{2})(\d{2})$/); // Fichário busca-avancada: YYYYMMDD
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return iso ? iso[1] : "";
};

const toCnae7 = (v: any): string => {
  const digits = String(v ?? "").replace(/\D/g, "");
  return digits ? digits.padStart(7, "0") : "";
};

// --- mappers por fonte (shape real inspecionado via curl) ---

function mapOpenCnpj(d: any, cnpj: string): EnrichedLead {
  const tel = (d.telefones || []).find((t: any) => t?.numero && !t.is_fax)
    || (d.telefones || []).find((t: any) => t?.numero);
  const principal = (d.cnaes || []).find((c: any) => c?.is_principal);
  return {
    name: d.nome_fantasia || d.razao_social || cnpj,
    razaoSocial: d.razao_social || "",
    nomeFantasia: d.nome_fantasia || "",
    phone: tel ? `(${tel.ddd}) ${tel.numero}` : "",
    email: d.email || "",
    address: [
      d.tipo_logradouro, d.logradouro, d.numero && `nº ${d.numero}`,
      d.complemento, d.bairro, d.municipio, d.uf,
    ].filter(Boolean).join(" "),
    cnpj,
    municipio: d.municipio || "",
    uf: d.uf || "",
    situacao: d.situacao_cadastral || "",
    cnaeId: toCnae7(d.cnae_principal),
    cnaeDescricao: principal?.descricao || "",
    _cnaesSec: (d.cnaes_secundarios || []).map(toCnae7).filter(Boolean),
    // OpenCNPJ não expõe código da natureza jurídica — só descrição
    naturezaJuridica: d.natureza_juridica || "",
    porte: d.porte_empresa || "",
    capitalSocial: d.capital_social != null ? String(d.capital_social) : "",
    dataAbertura: d.data_inicio_atividade || "",
    website: "",
  };
}

// minhareceita.org e BrasilAPI expõem o mesmo shape (mesma base Receita)
function mapMinhaReceita(d: any, cnpj: string): EnrichedLead {
  const tel = String(d.ddd_telefone_1 || d.ddd_telefone_2 || "").replace(/\D/g, "");
  const njCodigo = d.codigo_natureza_juridica ? String(d.codigo_natureza_juridica) : "";
  const njDesc = d.natureza_juridica || "";
  return {
    name: d.nome_fantasia || d.razao_social || cnpj,
    razaoSocial: d.razao_social || "",
    nomeFantasia: d.nome_fantasia || "",
    phone: tel ? `(${tel.slice(0, 2)}) ${tel.slice(2)}` : "",
    email: d.email || "",
    address: [
      d.descricao_tipo_de_logradouro, d.logradouro, d.numero && `nº ${d.numero}`,
      d.complemento, d.bairro, d.municipio, d.uf,
    ].filter(Boolean).join(" "),
    cnpj,
    municipio: d.municipio || "",
    uf: d.uf || "",
    situacao: d.descricao_situacao_cadastral || "",
    cnaeId: toCnae7(d.cnae_fiscal),
    cnaeDescricao: d.cnae_fiscal_descricao || "",
    _cnaesSec: (d.cnaes_secundarios || []).map((c: any) => toCnae7(c?.codigo)).filter(Boolean),
    naturezaJuridica: njCodigo && njDesc ? `${njCodigo} - ${njDesc}` : njDesc || njCodigo,
    porte: d.porte || d.descricao_porte || "",
    capitalSocial: d.capital_social != null ? String(d.capital_social) : "",
    dataAbertura: d.data_inicio_atividade || "",
    website: "",
  };
}

// Fichário devolve porte "ME" | "EPP" | "Demais" — normaliza p/ o vocabulário da Receita
// usado no resto do sistema (filtros do front e ImportLeadsService)
const FICHARIO_PORTE_OUT: Record<string, string> = {
  ME: "MICRO EMPRESA",
  EPP: "EMPRESA DE PEQUENO PORTE",
  DEMAIS: "DEMAIS",
};
const ficharioPorte = (p?: string) => FICHARIO_PORTE_OUT[norm(p || "")] || p || "";

// /cnpj/{cnpj} — sem CNAEs secundários; traz email, site e instagram
function mapFichario(d: any, cnpj: string): EnrichedLead {
  const end = d.endereco || {};
  return {
    name: d.nome_fantasia || d.razao_social || cnpj,
    razaoSocial: d.razao_social || "",
    nomeFantasia: d.nome_fantasia || "",
    phone: d.telefone || "",
    email: d.email || "",
    address: [
      end.logradouro, end.numero && `nº ${end.numero}`, end.complemento,
      end.bairro, end.municipio, end.uf,
    ].filter(Boolean).join(" "),
    cnpj,
    municipio: end.municipio || "",
    uf: end.uf || "",
    situacao: d.situacao || "",
    cnaeId: toCnae7(d.atividade_principal?.codigo),
    cnaeDescricao: d.atividade_principal?.descricao || "",
    _cnaesSec: [],
    naturezaJuridica: d.natureza_juridica || "",
    porte: ficharioPorte(d.porte),
    capitalSocial: d.capital_social != null ? String(d.capital_social) : "",
    dataAbertura: toIsoDate(d.data_abertura),
    website: d.site || "",
    instagram: d.instagram || "",
  };
}

// linha da busca-avancada (sem email/endereço/descrição do CNAE) — usada só
// quando a cascata de enrichment falha p/ aquele CNPJ
function mapFicharioRow(r: any, cnpj: string, cnae?: string): EnrichedLead {
  return {
    name: r.nome_fantasia || r.razao_social || cnpj,
    razaoSocial: r.razao_social || "",
    nomeFantasia: r.nome_fantasia || "",
    phone: r.telefone || "",
    email: "",
    address: [r.municipio, r.uf].filter(Boolean).join(" "),
    cnpj,
    municipio: r.municipio || "",
    uf: r.uf || "",
    situacao: r.situacao || "",
    cnaeId: toCnae7(cnae), // filtrado server-side pelo CNAE pedido
    cnaeDescricao: "",
    naturezaJuridica: r.natureza_juridica || "",
    porte: ficharioPorte(r.porte),
    capitalSocial: r.capital_social != null ? String(r.capital_social) : "",
    dataAbertura: toIsoDate(r.data_abertura),
    website: "",
  };
}

const ENRICH_SOURCES: Array<{
  name: string;
  url: (c: string) => string;
  map: (d: any, c: string) => EnrichedLead;
  headers?: () => Record<string, string>;
  enabled?: () => boolean;
}> = [
  // só com chave: no grátis a cota de 3.000/dia por IP acabaria no enrichment 1-a-1
  {
    name: "fichario",
    url: c => `${FICHARIO_BASE}/cnpj/${c}`,
    map: mapFichario,
    headers: ficharioHeaders,
    enabled: () => !!process.env.FICHARIO_API_KEY,
  },
  { name: "opencnpj", url: c => `https://api.opencnpj.org/${c}`, map: mapOpenCnpj },
  { name: "minhareceita", url: c => `https://minhareceita.org/${c}`, map: mapMinhaReceita },
  { name: "brasilapi", url: c => `https://brasilapi.com.br/api/cnpj/v1/${c}`, map: mapMinhaReceita },
];

// cascata [Fichário] → OpenCNPJ → minhareceita → BrasilAPI; lança RATE_LIMIT se todas falharem com 429
export const enrichCnpjCascade = async (cnpj: string): Promise<ScraperResult | null> => {
  const cleaned = cnpj.replace(/\D/g, "");
  if (cleaned.length !== 14) return null;

  let sawRateLimit = false;
  const sources = ENRICH_SOURCES.filter(s => !s.enabled || s.enabled());
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    try {
      const { data } = await axios.get(src.url(cleaned), {
        timeout: 10000,
        headers: src.headers ? src.headers() : UA,
      });
      if (i > 0) logger.info(`[CnpjSearch] ${cleaned} enriquecido via fallback ${src.name}`);
      return src.map(data, cleaned);
    } catch (err: any) {
      const status = err.response?.status;
      if (status === 429) sawRateLimit = true;
      logger.warn(
        `[CnpjSearch] ${src.name} falhou p/ ${cleaned} (HTTP ${status ?? err.code ?? "?"}): ${err.message}`
      );
      await delay(200); // intervalo entre calls da cascata
    }
  }
  if (sawRateLimit) throw new Error(RATE_LIMIT);
  return null;
};

// --- pós-filtros fail-closed: filtro setado + campo ausente/não-casante = rejeitado ---

const passesFilters = (lead: EnrichedLead, f: CnpjDiscoveryFilters): boolean => {
  const situacoes = toArray(f.situacao);
  if (situacoes.length) {
    if (!lead.situacao || !situacoes.some(v => norm(lead.situacao).includes(norm(v)))) return false;
  }
  const cnaes = toArray(f.cnae);
  if (cnaes.length) {
    const targets = cnaes.map(toCnae7);
    const ids = [lead.cnaeId, ...(lead._cnaesSec || [])].filter(Boolean);
    if (!targets.some(target => ids.includes(target))) return false;
  }
  const municipios = toArray(f.municipio);
  if (municipios.length) {
    if (!lead.municipio || !municipios.some(v => norm(lead.municipio).includes(norm(v)))) return false;
  }
  const naturezas = toArray(f.naturezaJuridica);
  if (naturezas.length) {
    const leadDigits = (lead.naturezaJuridica || "").match(/\d{3,4}/)?.[0] || "";
    const matches = naturezas.some(want => {
      const wantDigits = want.replace(/\D/g, "");
      const textMatch = norm(lead.naturezaJuridica || "").includes(norm(want));
      const codeMatch = !!wantDigits && !!leadDigits && leadDigits === wantDigits;
      return textMatch || codeMatch;
    });
    if (!matches) return false;
  }
  const portes = toArray(f.porte);
  if (portes.length) {
    // sem espaços: OpenCNPJ manda "Microempresa (ME)", o filtro manda "MICRO EMPRESA"
    const squash = (s: string) => norm(s).replace(/\s+/g, "");
    if (!lead.porte || !portes.some(v => squash(lead.porte).includes(squash(v)))) return false;
  }
  if (typeof f.capitalSocialMin === "number" && f.capitalSocialMin > 0) {
    // capitalSocial chega como "1500000", "1500000.00" ou "1.500.000,00" (BR)
    const raw = String(lead.capitalSocial || "").trim();
    const capital = raw.includes(",")
      ? parseFloat(raw.replace(/\./g, "").replace(",", "."))
      : parseFloat(raw);
    if (!(capital >= f.capitalSocialMin)) return false;
  }
  // excludeMei/dataAbertura: fail-open quando o campo não veio na fonte —
  // o QualityFilters pós-merge cobre os filtros de qualidade restantes
  if (f.excludeMei) {
    const porte = norm(lead.porte || "");
    const nj = norm(lead.naturezaJuridica || "");
    const njCodigo = (lead.naturezaJuridica || "").match(/\d{3,4}/)?.[0] || "";
    if (porte.includes("MEI") || nj.includes("EMPRESARIO INDIVIDUAL") || (njCodigo && njCodigo.startsWith("213"))) return false;
  }
  const aberturaIso = toIsoDate(lead.dataAbertura);
  if (f.dataAberturaMin && aberturaIso && aberturaIso < f.dataAberturaMin) return false;
  if (f.dataAberturaMax && aberturaIso && aberturaIso > f.dataAberturaMax) return false;
  if (f.temTelefone && !lead.phone) return false;
  if (f.temEmail && !lead.email) return false;
  // "parecidos com": fora a própria empresa (matriz e filiais = mesma raiz de 8 dígitos)
  const seedRoot = String(f.seedCnpj || "").replace(/\D/g, "").slice(0, 8);
  if (seedRoot.length === 8 && String(lead.cnpj || "").startsWith(seedRoot)) return false;
  return true;
};

// --- discovery ---

async function discoverViaBrasilIo(
  filters: CnpjDiscoveryFilters,
  fetchLimit: number,
  token: string
): Promise<string[]> {
  // API do Brasil.io só aceita 1 uf por request — itera por uf quando multi-select
  const ufs = toArray(filters.uf);
  const ufList: Array<string | undefined> = ufs.length ? ufs : [undefined];

  // keyword faz full-text search em razao_social; municipio (primeiro valor) reusa o search textual
  const searchTerm = filters.keyword?.trim() || toArray(filters.municipio)[0] || "";

  const cnpjSet = new Set<string>();

  for (const uf of ufList) {
    if (cnpjSet.size >= fetchLimit) break;
    const params: Record<string, string> = { page_size: "100" };
    if (uf) params.uf = uf;
    if (searchTerm) params.search = searchTerm;

    let page = 1;
    while (cnpjSet.size < fetchLimit) {
      try {
        const { data } = await axios.get(
          "https://api.brasil.io/v1/dataset/socios-brasil/empresas/data/",
          {
            params: { ...params, page },
            headers: { Authorization: `Token ${token}`, "User-Agent": "Whaticket/1.0" },
            timeout: 20000,
          }
        );
        const rows: any[] = data.results || [];
        for (const row of rows) {
          const c = String(row.cnpj || "").replace(/\D/g, "");
          if (c.length === 14) cnpjSet.add(c);
        }
        if (!data.next || rows.length === 0) break;
        page++;
        await delay(200);
      } catch (err: any) {
        logger.warn(
          `[CnpjSearch] Brasil.io page ${page} (uf=${uf ?? "-"}) HTTP ${err.response?.status ?? "?"}: ${err.message}`
        );
        break;
      }
    }
  }
  return [...cnpjSet];
}

// sem BRASILIO_TOKEN: busca por CNAE (uf opcional) — retorna registros já completos
// ponytail: guarda simples pra não deixar um usuário escolher 10 ufs x 10 cnaes e martelar a API
const MAX_MINHARECEITA_COMBOS = 12;

async function discoverViaMinhaReceita(
  filters: CnpjDiscoveryFilters,
  fetchLimit: number
): Promise<EnrichedLead[]> {
  const ufs = toArray(filters.uf);
  const cnaes = toArray(filters.cnae);
  const ufList: Array<string | undefined> = ufs.length ? ufs : [undefined];
  const cnaeList: Array<string | undefined> = cnaes.length ? cnaes : [undefined];

  const combos: Array<{ uf?: string; cnae?: string }> = [];
  for (const uf of ufList) {
    for (const cnae of cnaeList) {
      combos.push({ uf, cnae });
      if (combos.length >= MAX_MINHARECEITA_COMBOS) break;
    }
    if (combos.length >= MAX_MINHARECEITA_COMBOS) break;
  }

  const leads: EnrichedLead[] = [];
  const seen = new Set<string>();

  for (const combo of combos) {
    if (leads.length >= fetchLimit) break;
    let cursor = "";
    while (leads.length < fetchLimit) {
      const params: Record<string, string> = { limit: "100" };
      if (combo.uf) params.uf = combo.uf.toUpperCase();
      if (combo.cnae) params.cnae_fiscal = combo.cnae.replace(/\D/g, "");
      if (cursor) params.cursor = cursor;
      try {
        const { data } = await axios.get("https://minhareceita.org/", {
          params,
          headers: UA,
          timeout: 20000,
        });
        const rows: any[] = data.data || [];
        for (const row of rows) {
          const c = String(row.cnpj || "").replace(/\D/g, "");
          if (c.length === 14 && !seen.has(c)) {
            seen.add(c);
            leads.push(mapMinhaReceita(row, c));
          }
        }
        cursor = data.cursor ? String(data.cursor) : "";
        if (!cursor || rows.length === 0) break;
        await delay(250);
      } catch (err: any) {
        logger.warn(
          `[CnpjSearch] minhareceita discovery (uf=${combo.uf ?? "-"}, cnae=${combo.cnae ?? "-"}) HTTP ${err.response?.status ?? "?"}: ${err.message}`
        );
        break;
      }
    }
  }
  return leads;
}

// filtro do front ("MICRO EMPRESA" | "PEQUENO PORTE" | "DEMAIS" | "MEI" | "EPP") → Fichário
const toFicharioPorte = (v: string): string => {
  const n = norm(v);
  if (n.includes("MICRO") || n === "MEI" || n === "ME") return "ME";
  if (n.includes("PEQUENO") || n === "EPP") return "EPP";
  if (n.includes("DEMAIS")) return "Demais";
  return "";
};

type FicharioHit = { cnpj: string; row: any; cnae?: string };

// busca-avancada: filtra server-side (uf, cidade, cnae, porte, capital, situação,
// abertura, telefone) — 1 request = até 100 leads já filtrados. Exige UF + (CNAE ou
// cidade); a API aceita 1 CNAE por request, então itera uf × cidade × cnae.
async function discoverViaFichario(
  filters: CnpjDiscoveryFilters,
  fetchLimit: number
): Promise<FicharioHit[]> {
  const ufs = toArray(filters.uf);
  const cidades = toArray(filters.municipio);
  const cnaes = toArray(filters.cnae);
  const cnaeList: Array<string | undefined> = cnaes.length ? cnaes : [undefined];

  const combos: Array<{ uf: string; cidade: string; cnae?: string }> = [];
  outer: for (const uf of ufs) {
    for (const cidade of cidades) {
      for (const cnae of cnaeList) {
        combos.push({ uf, cidade, cnae });
        if (combos.length >= MAX_MINHARECEITA_COMBOS) break outer;
      }
    }
  }

  const portes = [...new Set(toArray(filters.porte).map(toFicharioPorte).filter(Boolean))];
  const situacoes = toArray(filters.situacao);

  const hits: FicharioHit[] = [];
  const seen = new Set<string>();

  for (const combo of combos) {
    if (hits.length >= fetchLimit) break;
    const params: Record<string, string> = {
      uf: combo.uf.toUpperCase(),
      cidade: combo.cidade,
      por_pagina: "100",
      // 1 situação → server-side; várias/nenhuma → "todas" + pós-filtro (todas exige cidade — ok)
      situacao: situacoes.length === 1 ? norm(situacoes[0]).toLowerCase() : "todas",
    };
    if (combo.cnae) params.cnae = toCnae7(combo.cnae);
    if (portes.length) params.porte = portes.join(",");
    if (filters.capitalSocialMin) params.capital_min = String(filters.capitalSocialMin);
    if (filters.dataAberturaMin) params.abertura_de = filters.dataAberturaMin;
    if (filters.dataAberturaMax) params.abertura_ate = filters.dataAberturaMax;
    if (filters.temTelefone) params.tem_telefone = "1";

    // API limita a 50 páginas
    for (let pagina = 1; pagina <= 50 && hits.length < fetchLimit; pagina++) {
      const { data } = await axios.get(`${FICHARIO_BASE}/busca-avancada`, {
        params: { ...params, pagina: String(pagina) },
        headers: ficharioHeaders(),
        timeout: 20000,
      });
      const rows: any[] = data.resultados || [];
      for (const row of rows) {
        const c = String(row.cnpj || "").replace(/\D/g, "");
        if (c.length === 14 && !seen.has(c)) {
          seen.add(c);
          hits.push({ cnpj: c, row, cnae: combo.cnae });
        }
      }
      if (rows.length < Number(data.por_pagina || 100) || pagina >= Number(data.paginas || 0)) break;
      await delay(FICHARIO_PAGE_DELAY);
    }
  }
  return hits;
}

// keyword sem BRASILIO_TOKEN — ponytail: /busca casa só o INÍCIO do nome
// ("padaria" acha "PADARIA X", não "X PADARIA"); Brasil.io faz full-text
async function discoverViaFicharioKeyword(
  filters: CnpjDiscoveryFilters,
  fetchLimit: number
): Promise<string[]> {
  const ufs = toArray(filters.uf);
  const cidades = toArray(filters.municipio);
  const ufList: Array<string | undefined> = ufs.length ? ufs : [undefined];
  const cidadeList: Array<string | undefined> = cidades.length ? cidades : [undefined];
  const set = new Set<string>();

  for (const uf of ufList) {
    for (const cidade of cidadeList) {
      if (set.size >= fetchLimit) return [...set];
      const params: Record<string, string> = { q: filters.keyword!.trim() };
      if (uf) params.uf = uf.toUpperCase();
      if (cidade) params.cidade = cidade;
      const { data } = await axios.get(`${FICHARIO_BASE}/busca`, {
        params,
        headers: ficharioHeaders(),
        timeout: 20000,
      });
      for (const row of data.resultados || []) {
        const c = String(row.cnpj || "").replace(/\D/g, "");
        if (c.length === 14) set.add(c);
      }
      await delay(FICHARIO_PAGE_DELAY);
    }
  }
  return [...set].slice(0, fetchLimit);
}

// enriquece CNPJ a CNPJ via cascata + pós-filtro; `fallback` = registro parcial
// usado quando a cascata não acha o CNPJ (ex.: linha da busca-avancada)
async function enrichAndFilter(
  cnpjList: string[],
  filters: CnpjDiscoveryFilters,
  maxResults: number,
  onProgress?: (current: number, total: number) => Promise<void>,
  fallback?: (cnpj: string) => EnrichedLead | null
): Promise<ScraperResult[]> {
  const results: ScraperResult[] = [];
  let processed = 0;
  let consecutiveRateLimits = 0;

  for (const cnpj of cnpjList) {
    if (results.length >= maxResults) break;

    let lead: EnrichedLead | null = null;
    try {
      lead = (await enrichCnpjCascade(cnpj)) as EnrichedLead | null;
      consecutiveRateLimits = 0;
    } catch (err: any) {
      if (err.message === RATE_LIMIT) {
        consecutiveRateLimits++;
        logger.warn(`[CnpjSearch] rate limit consecutivo ${consecutiveRateLimits}/3`);
        if (consecutiveRateLimits >= 3) {
          logger.warn("[CnpjSearch] 3 rate limits seguidos — retornando resultados parciais");
          break;
        }
      } else {
        logger.warn(`[CnpjSearch] enrich ${cnpj}: ${err.message}`);
      }
    }
    if (!lead && fallback) lead = fallback(cnpj);

    processed++;
    if (lead && passesFilters(lead, filters)) {
      delete lead._cnaesSec;
      results.push(lead);
      await onProgress?.(results.length, maxResults);
    }

    await delay(250); // entre TODOS os CNPJs processados — rate-limit safety
  }

  logger.info(`[CnpjSearch] ${processed} enriched → ${results.length} passed filters`);
  return results;
}

// "parecidos com CNPJ X" (lookalike): lê o CNPJ de referência e herda CNAE
// principal, UF e cidade dele — o que o usuário já preencheu tem prioridade.
// Com UF + cidade + CNAE o discovery cai na busca-avancada do Fichário.
// ponytail: /cnpj/{x}/concorrentes do Fichário faz o mesmo, mas devolve só 10.
async function applySeedCnpj(filters: CnpjDiscoveryFilters): Promise<CnpjDiscoveryFilters> {
  const seedCnpj = String(filters.seedCnpj || "").replace(/\D/g, "");
  if (!seedCnpj) return filters;
  if (seedCnpj.length !== 14) throw new Error("CNPJ de referência inválido (precisa de 14 dígitos).");

  let seed: ScraperResult | null = null;
  try {
    seed = await enrichCnpjCascade(seedCnpj);
  } catch (err: any) {
    logger.warn(`[CnpjSearch] seed ${seedCnpj}: ${err.message}`);
  }
  if (!seed?.cnaeId || !seed.uf) {
    throw new Error("CNPJ de referência não encontrado na Receita Federal.");
  }
  logger.info(
    `[CnpjSearch] parecidos com ${seedCnpj}: cnae=${seed.cnaeId} ${seed.municipio}/${seed.uf} porte=${seed.porte}`
  );
  return {
    ...filters,
    seedCnpj,
    keyword: undefined, // a busca é pelo perfil da referência, não por nome
    forceMinhaReceita: true,
    cnae: toArray(filters.cnae).length ? filters.cnae : [seed.cnaeId],
    uf: toArray(filters.uf).length ? filters.uf : [seed.uf],
    municipio: toArray(filters.municipio).length
      ? filters.municipio
      : seed.municipio ? [seed.municipio] : undefined,
  };
}

export const searchCnpjsByFilters = async (
  rawFilters: CnpjDiscoveryFilters,
  onProgress?: (current: number, total: number) => Promise<void>
): Promise<ScraperResult[]> => {
  const filters = await applySeedCnpj(rawFilters);
  const token = process.env.BRASILIO_TOKEN;
  const maxResults = resolveMaxResults(filters.maxResults, 1000);
  const fetchLimit = Math.min(maxResults * 3, 3000);

  const useBrasilIo = !!token && !filters.forceMinhaReceita;

  if (!useBrasilIo && filters.keyword?.trim() && !filters.forceMinhaReceita) {
    // keyword sem BRASILIO_TOKEN: Fichário /busca (prefixo do nome) + enrichment
    try {
      const cnpjList = await discoverViaFicharioKeyword(filters, fetchLimit);
      logger.info(`[CnpjSearch] Fichário keyword "${filters.keyword}": ${cnpjList.length} CNPJs`);
      return await enrichAndFilter(cnpjList, filters, maxResults, onProgress);
    } catch (err: any) {
      logger.warn(`[CnpjSearch] Fichário keyword HTTP ${err.response?.status ?? "?"}: ${err.message}`);
      throw new Error(
        "Busca por palavra-chave requer BRASILIO_TOKEN (grátis em brasil.io/auth/tokens/). Sem o token, informe filters.cnae."
      );
    }
  }
  if (!useBrasilIo && !filters.cnae) {
    throw new Error(
      "Configure BRASILIO_TOKEN no .env ou informe filters.cnae para discovery via minhareceita.org."
    );
  }

  if (!useBrasilIo) {
    // UF + cidade: Fichário filtra cidade/porte/capital/abertura no servidor; a
    // minhareceita varre a UF inteira e só pós-filtra a cidade. Erro/vazio → minhareceita.
    if (toArray(filters.uf).length && toArray(filters.municipio).length) {
      try {
        const hits = await discoverViaFichario(filters, fetchLimit);
        logger.info(`[CnpjSearch] Fichário busca-avancada: ${hits.length} CNPJs`);
        if (hits.length) {
          const byCnpj = new Map(hits.map(h => [h.cnpj, h]));
          const viaFichario = await enrichAndFilter(
            hits.map(h => h.cnpj), filters, maxResults, onProgress,
            c => {
              const h = byCnpj.get(c);
              return h ? mapFicharioRow(h.row, c, h.cnae) : null;
            }
          );
          if (viaFichario.length) return viaFichario;
        }
      } catch (err: any) {
        logger.warn(
          `[CnpjSearch] Fichário busca-avancada HTTP ${err.response?.status ?? "?"}: ${err.message} — fallback minhareceita`
        );
      }
    }

    // minhareceita: registros já vêm completos — só pós-filtrar
    const results: ScraperResult[] = [];
    const leads = await discoverViaMinhaReceita(filters, fetchLimit);
    for (const lead of leads) {
      if (results.length >= maxResults) break;
      if (!passesFilters(lead, filters)) continue;
      delete lead._cnaesSec;
      results.push(lead);
      await onProgress?.(results.length, maxResults);
    }
    logger.info(`[CnpjSearch] minhareceita: ${leads.length} fetched → ${results.length} passed filters`);
    return results;
  }

  // Brasil.io: discovery retorna só CNPJs — enriquecer um a um via cascata
  const cnpjList = await discoverViaBrasilIo(filters, fetchLimit, token!);
  if (!cnpjList.length) return [];
  return enrichAndFilter(cnpjList, filters, maxResults, onProgress);
};
