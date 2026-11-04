import {
  Table, Column, CreatedAt, UpdatedAt, Model,
  DataType, BelongsTo, ForeignKey
} from "sequelize-typescript";
import Company from "./Company";

export interface ScraperResult {
  name: string;
  phone?: string;
  email?: string;
  website?: string;
  address?: string;
  rating?: string;
  category?: string;
  // CNPJ fields
  cnpj?: string;
  razaoSocial?: string;
  nomeFantasia?: string;
  cnaeId?: string;
  cnaeDescricao?: string;
  naturezaJuridica?: string;
  situacao?: string;
  porte?: string;
  municipio?: string;
  uf?: string;
  // social enrichment
  instagram?: string;
  twitter?: string;
  linkedin?: string;
  facebook?: string;
  instagramPhone?: string;
  googleMapsUrl?: string;
  // dados adicionais da Receita Federal
  capitalSocial?: string;
  dataAbertura?: string;
  // WhatsApp validado (dígitos, formato E.164 sem +)
  phoneValid?: boolean;
  // conselho profissional (ex.: CAU)
  registro?: string;      // número do registro profissional no conselho
  registroTipo?: string;  // tipo do registro/conselho, ex.: "CAU"
  // validação WhatsApp (pós-scrape, via sessão conectada da empresa)
  hasWhatsapp?: boolean;
  whatsappChecked?: boolean;
  // enriquecimento cruzado: fontes que complementaram o lead
  enrichedFrom?: string[];  // ex.: ["receita"]
  // busca global: fontes de origem do lead (ex.: ["google_maps","cnpj_search"])
  sources?: string[];
  reviewsCount?: number;       // total de avaliações no Maps (só Apify fornece)
  // dados extra do Google Maps (Apify compass~crawler-google-places)
  placeId?: string;            // Google place_id — chave de dedupe estável
  categories?: string[];       // todas as categorias do Maps (whitelist/blacklist)
  cep?: string;                // postalCode do endereço
  lat?: number;
  lng?: number;
  temporarilyClosed?: boolean; // cortado junto com permanentlyClosed quando skipClosedPlaces
  openingHours?: string;       // resumo do horário de funcionamento (detail page)
  hasPopularTimes?: boolean;   // tem histograma de movimento = negócio com fluxo real
  imageUrl?: string;           // foto principal do estabelecimento
  reviewsTags?: string[];      // termos frequentes nas avaliações (detail page)
  // decisores extraídos do site da empresa (add-on leads enrichment)
  decisionMakers?: {
    name?: string;
    jobTitle?: string;
    email?: string;
    phone?: string;
    linkedin?: string;
    department?: string;
  }[];
  leadScore?: number;          // 0-100 — calculado ao fim do pipeline
  leadTier?: "gold" | "silver" | "bronze";
  imported?: boolean;
  // Classificação anti-repetição (DedupeService.classifyResults):
  // "new" = inédito | "seen_job" = já capturado em outra busca |
  // "seen_list" = já está em uma lista de contatos | "seen_contact" =
  // já é um Contact da empresa (unificado no import).
  dedupeStatus?: "new" | "seen_job" | "seen_list" | "seen_contact";
  dedupeInfo?: { jobId?: number; contactId?: number; contactListId?: number };
  existsInContacts?: boolean;
  // feedback manual do usuário sobre o lead (ver POST .../results/:index/feedback)
  verdict?: "good" | "bad";
  verdictAt?: string;
  // Carimbados no import do job
  importedAt?: string;
  contactId?: number;
  contactListItemId?: number;
}

// Campos de filtro que aceitam seleção única ou múltipla — normalizados para
// array em runtime (ver toArray() em ScraperFilterUtils). Mantém string única
// aceita por retrocompatibilidade com jobs/integrações já existentes.
export type MultiValue = string | string[];

export interface ScraperFilters {
  // google_maps
  keyword?: string;
  city?: MultiValue;
  state?: MultiValue;
  // geo: busca por área no mapa (alternativa a city/state)
  lat?: number;
  lng?: number;
  radiusKm?: number;
  // cnpj (enrich)
  cnpjs?: string[];
  // cnpj_search (discovery)
  // "parecidos com": CNPJ de referência → herda CNAE/UF/cidade e exclui a própria raiz
  seedCnpj?: string;
  cnae?: MultiValue;
  naturezaJuridica?: MultiValue;
  situacao?: MultiValue;
  // quando situacao está setada: corta também leads SEM dado de situação
  // (fail-closed) — sem isso, um lead do Maps sem CNPJ passa por não ter o campo
  situacaoStrict?: boolean;
  porte?: MultiValue;        // escala do negócio: MEI | MICRO EMPRESA | EPP | DEMAIS
  capitalSocialMin?: number; // capital social mínimo em R$ (pós-filtro Receita)
  uf?: MultiValue;
  municipio?: MultiValue;
  regional?: MultiValue;
  temTelefone?: boolean;
  temEmail?: boolean;
  // 0/undefined = sem limite (até o teto absoluto de segurança do source)
  maxResults?: number;
  // ig_followers
  igTargetHandle?: string;
  // conselho (conselhos profissionais: CAU, futuramente CREA/CRM...)
  conselho?: "cau";
  conselhoTipo?: "profissional" | "empresa" | "ambos";
  // dedupe: quando true (padrão), ignora leads já capturados por qualquer job anterior da empresa
  skipDuplicates?: boolean;
  // carteira: usuário responsável já atribuído no momento da importação
  walletUserId?: number;
  // busca global: fontes habilitadas (default: todas aplicáveis)
  sources?: string[];
  // presets de público: múltiplas keywords para a RF (texto em razão social)
  // e múltiplas queries para o Maps num mesmo job (ex.: "loja de lustres")
  keywords?: MultiValue;
  mapQueries?: MultiValue;
  preset?: string; // identificador do preset (ex.: "arquitetos", "lojistas")
  // qualidade do lead (google_maps + global) — pós-filtros baratos antes do enrich
  minRating?: number;          // nota mínima no Maps (0-5, ex.: 4.0)
  minReviews?: number;         // mínimo de avaliações no Maps
  skipClosedPlaces?: boolean;  // pular "permanently closed" — default true no Apify
  onlyWithWebsite?: boolean;   // exige website próprio
  onlyWithoutWebsite?: boolean;// inverso (ex.: prospectar p/ vender site)
  onlyCellPhone?: boolean;     // só celular BR (canonical 55DDD9XXXXXXXX) — fail-closed
  excludeKeywords?: MultiValue;// blacklist de termos no nome/razão social
  // termos/categorias aprendidos por rejeição — mesclados à blacklist da empresa
  // (preenchido server-side; o frontend pode enviar excludeKeywords normal)
  // receita federal
  excludeMei?: boolean;        // excluir MEI / Empresário Individual
  dataAberturaMin?: string;    // YYYY-MM-DD — abertas a partir de
  dataAberturaMax?: string;    // YYYY-MM-DD — abertas até
  // google maps (apify) — filtros extras do actor
  includeCategories?: MultiValue; // whitelist de categorias do Maps (categoryFilterWords — servidor)
  excludeCategories?: MultiValue; // blacklist de categorias — pós-filtro local (grátis)
  countryCode?: string;           // default "BR" — trava resultados no país
  exactMatch?: boolean;           // searchMatching "only_exact" (mais estrito que only_includes)
  allPlacesMode?: boolean;        // varrer TODOS os estabelecimentos da área (ignora queries)
  // add-ons pagos do actor (opt-in; custo por lugar/decisor)
  scrapeDetails?: boolean;        // detail page + diretórios + web results (flat $0.002/place)
  enrichLeads?: boolean;          // decisores do site (nome/cargo/email) — $0.005/lead
  leadsMaxPerPlace?: number;      // máx. decisores por lugar (1-10, default 3)
  leadsDepartments?: MultiValue;  // departamentos: c_suite|sales|marketing|operations|...
  enrichSocialProfiles?: boolean; // perfis sociais enriquecidos (seguidores/bio) — caro
}

@Table
class LeadScraperJob extends Model<LeadScraperJob> {
  @Column({ type: DataType.INTEGER, autoIncrement: true, primaryKey: true })
  id: number;

  @ForeignKey(() => Company)
  @Column
  companyId: number;

  @BelongsTo(() => Company)
  company: Company;

  @Column({ type: DataType.STRING, allowNull: false })
  source: "google_maps" | "cnpj" | "cnpj_search" | "ig_followers" | "conselho";

  @Column({ type: DataType.ENUM("pending", "running", "done", "error", "cancelled"), defaultValue: "pending" })
  status: "pending" | "running" | "done" | "error" | "cancelled";

  @Column({ type: DataType.JSON, defaultValue: {} })
  filters: ScraperFilters;

  @Column({ type: DataType.JSON, defaultValue: [] })
  results: ScraperResult[];

  @Column({ defaultValue: 0 })
  progress: number;

  @Column({ defaultValue: 0 })
  totalFound: number;

  @Column(DataType.TEXT)
  errorMessage: string;

  // Status do envio em lote dos contatos importados para o ERP (via n8n)
  @Column(DataType.STRING)
  erpSyncStatus: "pending" | "sent" | "failed" | null;

  @Column(DataType.DATE)
  erpSyncedAt: Date | null;

  @Column(DataType.TEXT)
  erpSyncError: string | null;

  @CreatedAt
  createdAt: Date;

  @UpdatedAt
  updatedAt: Date;
}

export default LeadScraperJob;
