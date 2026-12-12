import type { Messages } from './en';

// Turkish. Same shape as en.ts (the source of truth).
export const tr: Messages = {
  meta: {
    title: 'Hangar: Supabase, uygulamalar ve veritabanları kendi sunucularında',
    description:
      'Hangar, kendi Linux sunucuların için açık kaynaklı bir yönetim paneli. Supabase projelerini, uygulamaları ve veritabanlarını çalıştırır; şifreli yedekler, belirli bir ana geri dönüş ve AI agent’lar için tek bir MCP bağlantısıyla.',
    ogAlt: 'Hangar: kendi sunucunda Supabase projeleri, uygulamalar ve servisler',
    docsSuffix: 'Hangar dokümanları',
  },
  nav: {
    label: 'Ana menü',
    features: 'Özellikler',
    how: 'Nasıl çalışır',
    mcp: 'MCP',
    backups: 'Yedekler',
    docs: 'Dokümanlar',
    github: 'GitHub',
    home: 'Hangar ana sayfa',
    language: 'Dil',
    theme: 'Açık ya da koyu temaya geç',
    skip: 'İçeriğe geç',
  },
  hero: {
    eyebrow: 'Açık kaynak · Kendi sunucunda · AGPL-3.0',
    titleA: 'Bütün yığının,',
    titleB: 'sakin bir hangarda.',
    lead: 'Hangar, Supabase projelerini, uygulamaları ve veritabanlarını kendi sunucularında çalıştırır. Deploy, adresler, yedek ve geri dönüş için tek panel; AI agent’ların da aynısını yapabilmesi için tek bir MCP bağlantısı.',
    primary: 'Başla',
    secondary: 'GitHub’da gör',
    installLabel: 'Bir Linux sunucusuna kur',
    copy: 'Kopyala',
    copied: 'Kopyalandı',
    artLabel:
      'Çizim: kapısı açık bir hangar. İçeride numaralı park yerlerinde bir Supabase projesi, bir Next.js uygulaması, bir Postgres veritabanı, bir Redis kuyruğu ve bir analiz uygulaması duruyor; kapıdan dışarı bir pist çizgisi uzanıyor.',
    running: 'çalışıyor',
    bay: 'Park',
  },
  craft: {
    eyebrow: 'Ne çalıştırır',
    title: 'Dört tür araç. Tek hangar.',
    lead: 'Her şey senin sunucularında, Docker’da, Hangar’ın yönettiği proxy’nin arkasında çalışır. Her türün panelde kendi sayfası, AI agent’ın için de kendi araçları var.',
    items: [
      {
        key: 'supabase',
        title: 'Supabase projeleri',
        body: 'Her proje, Supabase’in resmi self-host imajlarından kurulan izole bir yığındır: Postgres, Auth, Data API, Storage, Realtime ve Edge Functions; kendi adresi ve senin girişinin arkasında Studio ile.',
        tags: ['Studio', 'Edge Functions', 'Auth ayarları', 'Sürüm güncelleme'],
      },
      {
        key: 'apps',
        title: 'Uygulamalar',
        body: 'Bir Git reposundan ya da kodu yükleyerek deploy et: Next.js, Node, Vite ve statik siteler ya da herhangi bir Dockerfile. Kesintisiz deploy, geri alma, işçiler ve zamanlanmış işler. Statik siteleri container olmadan doğrudan proxy sunar.',
        tags: ['Push’ta deploy', 'Geri alma', 'Cron ve işçiler', 'Gizli dosyalar'],
      },
      {
        key: 'services',
        title: 'Servisler',
        body: 'Tek tıkla Postgres, MongoDB ve Redis; Küçük, Orta ya da Büyük boyutta, ayarları bellek sınırına göre seçilmiş olarak. Bir uygulamaya bağla, uygulama bağlantı adresini özel bir ağ üzerinden alsın.',
        tags: ['Postgres', 'MongoDB', 'Redis', 'Özel ağlar'],
      },
      {
        key: 'ready',
        title: 'Hazır uygulamalar',
        body: 'Resmi imajlarından Umami, Plausible ve Uptime Kuma; her biri kendi adresi, boyut seçenekleri ve diğer her şeyle aynı şifreli yedeklerle.',
        tags: ['Umami', 'Plausible', 'Uptime Kuma'],
      },
    ],
  },
  how: {
    eyebrow: 'Nasıl çalışır',
    title: 'Boş bir sunucudan kalkışa üç adım.',
    steps: [
      {
        title: 'Kur',
        body: 'Kurulumu Docker’lı bir Linux sunucusunda çalıştır. Hangar kendi Caddy’sinin arkasında ya da zaten kullandığın nginx’in yanında açılır ve ilk yönetici için tek kullanımlık bir kurulum bağlantısı verir.',
      },
      {
        title: 'Sunucu ekle',
        body: 'Tek komutla yeni sunucu ekle. Ajanı panele kendisi bağlanır; açık port, VPN ya da SSH gerekmez. Uygulamaları, servisleri ve projeleri sonra sunucular arasında taşı.',
      },
      {
        title: 'Yayına al',
        body: 'Bir Supabase projesi aç, bir uygulama deploy et, bir veritabanı bağla, alan adı ekle. Sertifikalar Let’s Encrypt’ten gelir; Cloudflare DNS kayıtları senin yerine eklenebilir.',
      },
    ],
    diagram: {
      servers: 'Sunucuların',
      main: 'ana',
      joined: 'katılmış',
      dialOut: 'kendisi bağlanır · wss',
      core: 'core',
      coreSub: 'panel · API · MCP',
      coreNote: 'Docker erişimi yok',
      agent: 'agent',
      agentSub: 'Docker · build · yedek',
      agentNote: 'sabit bir işlem listesi',
      proxy: 'proxy',
      proxySub: 'Caddy ya da nginx · TLS',
      craft: 'Araçlar',
      internet: 'alan adların',
      label:
        'Şema: Hangar’ın core’u (panel, API ve MCP; Docker erişimi yok), Docker erişimi olan tek süreç olan agent ile konuşur. Agent Supabase projelerini, uygulamaları ve servisleri çalıştırır. Bir proxy bunları alan adlarında sunar. Katılmış sunucular kendi agent’larını çalıştırır ve panele kendileri bağlanır.',
    },
    splitTitle: 'Tasarımdan gelen yetki ayrımı',
    splitBody:
      'Panel ve API, Docker soketi olmadan, yetkisiz bir kullanıcıyla çalışır. Docker’a yalnızca agent dokunur: yerel bir soket üzerinden, kapalı bir işlem listesiyle ve her komutu kabuk (shell) olmadan çalıştırarak.',
  },
  showcase: {
    eyebrow: 'Panel',
    title: 'Bütün sunucular için tek kontrol kulesi.',
    lead: 'Burada gördüğün panel senin sunucunda çalışır; İngilizce ya da Türkçe, açık ya da koyu.',
    soon: 'Ekran görüntüsü yakında',
    items: [
      {
        key: 'overview',
        title: 'Genel bakış haritası',
        body: 'Bütün sunucular tek bakışta: projeler, uygulamalar ve servisler çalıştıkları sunucunun etrafında döner; canlı CPU, bellek ve disk.',
      },
      {
        key: 'project',
        title: 'Supabase projeleri',
        body: 'Bileşenler, anahtarlar, Auth ayarları, Edge Functions, sürüm güncellemeleri ve Studio; proje proje.',
      },
      {
        key: 'deploys',
        title: 'Deploy’lar',
        body: 'Build logları, sağlık kontrolünden geçen geçiş, GitHub kontrollerini bekleyen deploy’lar ve tek tıkla geri alma.',
      },
      {
        key: 'domains',
        title: 'Alan adları',
        body: 'Bütün adresler tek listede: yönlendirmeler, yollar, DNS ipuçları ve sertifika durumu.',
      },
      {
        key: 'backups',
        title: 'Yedekler',
        body: 'Zamanlama, belirli bir ana geri dönüş, doğrulama ve geri dönüş tatbikatı raporları.',
      },
      {
        key: 'groups',
        title: 'Grup tuvali',
        body: 'Bir ürünün mimarisi tuval üzerinde: hangi uygulama hangi veritabanını, projeyi ve yolu kullanıyor.',
      },
    ],
  },
  mcp: {
    eyebrow: 'AI agent’lar için',
    title: 'Tek MCP bağlantısı. Sınırlarını sen çizersin.',
    lead: 'Hangar kendi MCP sunucusuyla gelir. Agent’lar Supabase projesi açar, migration uygular, uygulama deploy eder, log okur ve adresleri kontrol eder; panelle aynı kurallarla.',
    tools: (n: number) => `${n} araç`,
    familyLabels: {
      hangar_: 'sunucular, alan adları, gruplar, uptime',
      supabase_: 'projeler, SQL, fonksiyonlar, PITR',
      app_: 'deploy, dosyalar, env, işler',
      service_: 'veritabanları ve hazır uygulamalar',
    },
    scopesTitle: 'Her token ölçüsüne göre kesilir',
    scopes: ['Yalnızca okuma', 'Tek proje', 'Silmeyi engelle', '7 ile 365 gün arası geçerlilik'],
    clients: 'Claude Code, Claude, Codex, Gemini, VS Code ve Streamable HTTP konuşan her istemciyle çalışır.',
    askLabel: 'Sen istersin',
    ask: 'Supabase girişli bir yapılacaklar uygulaması yap ve todo.example.com’da yayına al.',
    agentLabel: 'Agent çağırır',
    more: 'İstemci kurulumu',
  },
  backups: {
    eyebrow: 'Yedek ve geri dönüş',
    title: 'Açıp denediğin yedekler.',
    lead: 'Bir yedek ancak geri yüklendiğinde sayılır. Hangar her şeyi sunucudan çıkmadan şifreler, sonra da geri getirebildiğini kanıtlamaya devam eder.',
    items: [
      {
        title: 'Kaynağında şifreli',
        body: 'Yedekler senin açık anahtarına age ile şifrelenir ve S3 uyumlu herhangi bir depoya yazılır. Hangar onları asla değiştirmez ya da silmez; saklama süresini deponun kuralları belirler.',
      },
      {
        title: 'Belirli bir ana dönüş',
        body: 'Write-ahead log’lar en geç beş dakikada bir gönderilir. Bir an seç, Hangar onu canlı projenin yanında yeni bir projeye geri yüklesin.',
      },
      {
        title: 'Doğrulama ve tatbikat',
        body: 'Doğrulama en yeni yedekleri geçici veritabanlarına açar. Geri dönüş tatbikatı, elle ya da her ay, canlı hiçbir şeye dokunmadan her şeyi açar ve tam bir geri dönüşün ne kadar süreceğini hesaplar.',
      },
      {
        title: 'Bütün sunucuyu geri getir',
        body: 'Tek komut kaybolan ana sunucuyu kullanıcıları, projeleri, servisleri ve uygulamalarıyla geri getirir. Kaybolan katılmış sunucu panelden yeniden kurulur.',
      },
    ],
    keyNote:
      'Özel anahtar sende kalır. Yalnızca geri yüklerken yapıştırılır; otomatik doğrulama için saklamayı sen seçmedikçe.',
  },
  more: {
    eyebrow: 'Ayrıca',
    title: 'Kontrol panelinin geri kalanı.',
    items: [
      {
        icon: 'globe',
        title: 'Alan adları ve yönlendirme',
        body: 'Herhangi bir adrese yönlendirme, /api/ gibi yolları başka bir uygulamaya verme, SaaS için tanımsız alan adlarını karşılama ve otomatik Cloudflare DNS.',
      },
      {
        icon: 'server',
        title: 'Birden çok sunucu',
        body: 'Sunucuları tek komutla ekle, kaynakları aralarında taşı; sunucular birbirini izlesin ve biri sessizleşince haber versin.',
      },
      {
        icon: 'bell',
        title: 'Bildirimler',
        body: 'Telegram, e-posta, Discord, Slack, ntfy ve imzalı webhook’lar. Her kanal kendi olaylarını seçer: başarısız deploy’dan haftalık rapora.',
      },
      {
        icon: 'clock',
        title: 'Uptime ve durum sayfası',
        body: 'Her sunucudan HTTP kontrolleri, bir adres düştüğünde ya da yalnızca kısmen erişilebildiğinde uyarı ve herkese açık bir durum sayfası.',
      },
      {
        icon: 'shield',
        title: 'Kullanıcılar ve güvenlik',
        body: 'Passkey’ler, doğrulama uygulaması kodları, kurtarma kodları, güvenilir ağlar, giriş uyarıları ve her değişikliğin işlem kaydı.',
      },
      {
        icon: 'user',
        title: 'Sunucuyu paylaş',
        body: 'Yalnızca kendi kaynaklarını gören üyeler davet et; sayı, bellek, CPU, sunucu ve alan adı kotalarıyla.',
      },
      {
        icon: 'layers',
        title: 'Gruplar',
        body: 'Bir ürünün uygulamalarını, servislerini ve projelerini bir araya getir, mimarisini tuval üzerinde gör.',
      },
      {
        icon: 'bolt',
        title: 'Güncellemeler',
        body: 'Hangar kendini main dalından ya da kararlı sürümlerden günceller; her Supabase projesini istediğin zaman yeni sürüme taşır.',
      },
    ],
  },
  open: {
    eyebrow: 'Açık kaynak',
    title: 'Çalıştırmak, okumak ve değiştirmek senin elinde.',
    body: 'Hangar, GNU AGPL-3.0 lisanslı özgür bir yazılımdır. Supabase’in resmi self-host imajlarını değiştirmeden çalıştırır ve verini senin kontrol ettiğin sunucularda tutar.',
    github: 'GitHub’da kaynak kod',
    license: 'Lisans',
    security: 'Güvenlik politikası',
    contributing: 'Katkıda bulunmak',
    disclaimer: 'Hangar, Supabase, Inc. ile bağlantılı değildir ve onun tarafından desteklenmez.',
  },
  quick: {
    eyebrow: 'Hızlı başlangıç',
    title: 'Kalkışa hazır.',
    lead: 'Docker Engine ve Compose 2.24 ya da üstü kurulu bir Linux sunucusu (amd64 ya da arm64) ve panel için bir alan adı gerekir.',
    comment: '# sonra verdiği tek kullanımlık kurulum bağlantısını aç',
    docs: 'Kurulum rehberini oku',
  },
  footer: {
    tagline: 'Kendi sunucunda Supabase projeleri, uygulamalar ve servisler.',
    product: 'Ürün',
    docs: 'Dokümanlar',
    project: 'Proje',
    links: {
      introduction: 'Giriş',
      quickStart: 'Hızlı başlangıç',
      installation: 'Kurulum',
      mcp: 'MCP',
      api: 'API',
      changelog: 'Değişiklikler',
      license: 'Lisans (AGPL-3.0)',
      security: 'Güvenlik',
      contributing: 'Katkıda bulunmak',
      github: 'GitHub',
    },
    rights: 'GNU AGPL-3.0 lisanslı özgür yazılım.',
  },
  docs: {
    fallbackTitle: 'Henüz çevrilmedi',
    fallback: 'Bu sayfanın henüz Türkçe çevirisi yok, bu yüzden İngilizce sürümü gösteriliyor.',
    edit: 'Bu sayfayı GitHub’da düzenle',
  },
  redirect: {
    title: 'Hangar',
    choose: 'Bir dil seç',
  },
};
