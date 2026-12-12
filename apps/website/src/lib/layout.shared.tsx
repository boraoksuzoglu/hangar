import { uiTranslations } from 'fumadocs-ui/i18n';
import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { WordmarkImage } from '@/components/logo';
import { i18n } from './i18n';
import { GITHUB_URL } from './site';

// Fumadocs UI strings. English comes with Fumadocs; Turkish is here.
export const translations = i18n
  .translations()
  .extend(uiTranslations())
  .add({
    en: { displayName: 'English' },
    tr: {
      displayName: 'Türkçe',
      'Search(search trigger)': 'Ara',
      'Search(search dialog)': 'Dokümanlarda ara',
      'Open Search(search trigger)(aria-label)': 'Aramayı aç',
      'Close Search(search dialog)(aria-label)': 'Aramayı kapat',
      'No results found(search dialog)': 'Sonuç bulunamadı',
      'Search failed(search dialog)': 'Arama başarısız oldu',
      'Search failed, showing results for {query}(search dialog)':
        'Arama başarısız oldu, {query} için sonuçlar gösteriliyor',
      'On this page(table of contents)': 'Bu sayfada',
      'No Headings(table of contents)': 'Başlık yok',
      'Table of Contents(inline table of contents)': 'İçindekiler',
      'Last updated on(page footer)': 'Son güncelleme',
      'Choose a language(language switcher)': 'Dil seç',
      'Next Page(pagination)': 'Sonraki sayfa',
      'Previous Page(pagination)': 'Önceki sayfa',
      'Edit on GitHub(edit page)': 'GitHub’da düzenle',
      'Toggle Theme(theme switcher)(aria-label)': 'Temayı değiştir',
      'Light(theme switcher)(aria-label)': 'Açık',
      'Dark(theme switcher)(aria-label)': 'Koyu',
      'System(theme switcher)(aria-label)': 'Sistem',
      'Open Sidebar(sidebar)(aria-label)': 'Kenar çubuğunu aç',
      'Close Sidebar(sidebar)(aria-label)': 'Kenar çubuğunu kapat',
      'Close Sidebar(aria-label)': 'Kenar çubuğunu kapat',
      'Collapse Sidebar(sidebar)(aria-label)': 'Kenar çubuğunu daralt',
      'Show Sidebar(sidebar)': 'Kenar çubuğunu göster',
      'Hide Sidebar(sidebar)': 'Kenar çubuğunu gizle',
      'Toggle Menu(home layout header)(aria-label)': 'Menüyü aç/kapat',
      'Skip to Content(skip link)': 'İçeriğe geç',
      'Copy Text(code block)(aria-label)': 'Metni kopyala',
      'Copied Text(code block)(aria-label)': 'Kopyalandı',
      'Copy Anchor Link(heading anchor)(aria-label)': 'Bağlantıyı kopyala',
      'Copied Anchor Link(heading anchor)(aria-label)': 'Bağlantı kopyalandı',
      'Page Not Found(404 not found page)': 'Sayfa bulunamadı',
      'Back to Home(404 not found page)': 'Ana sayfaya dön',
      'The page you are looking for might have been removed, had its name changed, or is temporarily unavailable.(404 not found page)':
        'Aradığın sayfa kaldırılmış, adı değişmiş ya da geçici olarak erişilemiyor olabilir.',
    },
  });

export function baseOptions(lang: string): BaseLayoutProps {
  return {
    nav: { title: <WordmarkImage size={28} />, url: `/${lang}/` },
    githubUrl: GITHUB_URL,
  };
}
