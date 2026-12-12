# Supabase Cloud ile farklar

Hangar, Supabase'in resmi self-host imajlarını değiştirmeden çalıştırır; her proje ayrı bir Supabase kurulumudur.

## Aynı

- Postgres 17 ve extension'lar (pgvector, pg_cron, pgmq, Vault, PostGIS…), RLS
- Studio: Table Editor, SQL Editor, Auth, Storage ekranları
- Auth: e-posta/şifre, magic link, OTP, OAuth sağlayıcıları, MFA
- REST (PostgREST), GraphQL, Realtime, Storage
- `supabase-js` ve diğer istemciler; yeni `sb_publishable_…` / `sb_secret_…` anahtarlar ve eski anon/service_role anahtarları
- MCP: resmi `@supabase/mcp-server-supabase` araçları (tek bağlantı, bütün projeler)

## Farklı

- **SMTP'yi sen bağlarsın** (panel → Auth ayarları). SMTP yokken e-posta onayı kapalı başlar.
- **Auth ayarları** (Site URL, yönlendirme adresleri, OAuth, SMTP) Hangar panelinden yapılır; kaydedince Auth yeniden başlar.
- **Studio** panelden "Studio'yu aç" ile, projenin kendi adresinde açılır; kullanılmayınca kapanır.
- **CLI:** `supabase link`, `supabase db push`, `functions deploy`, `secrets set` gibi bulut komutları çalışmaz. Yerine panel ve MCP (`apply_migration`, `execute_sql`…) kullanılır.
- **Loglar:** Logs Explorer (analytics) varsayılan kapalı. Panelde servis logları var; MCP'de `get_logs` container loglarından gelir.
- **Yedek:** her gece şifreli, S3 uyumlu depoya; **PITR yok** (en fazla bir günlük kayıp; istenince "Şimdi yedek al").
- **Proje oluşturma** panelden (MCP'deki `create_project` panele yönlendirir), çünkü her projenin bir adresi olmalı.
- Doğrudan Postgres bağlantısı (5432) dışarıya kapalı.

## Yok

Branching, takım/organizasyon faturalandırma, read replica, bölge seçimi, yönetilen Supabase sürüm güncellemeleri (sürüm seti Hangar sürümüyle gelir), Edge Functions'ı panelden yayınlama (planlandı).
