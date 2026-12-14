# Proje: Tır Parkı Randevu Takip Eklentisi (Manifest V3)

## Temel Kurallar
- Hedef site: `tirparklari.com.tr` (Kapılar: Hamzabeyli, Cilvegözü).
- Harici sunucu, veritabanı veya dış CDN (Tailwind/Bootstrap CDN vb.) KULLANILMAYACAK. Tüm kodlar saf HTML, CSS ve Vanilla JS ile yerel çalışacak.
- Tüm veriler `chrome.storage.local` üzerinde tutulacak.
- **Güvenlik Sınırı:** Form doldurma (MRN, plaka, dorse, T1, TC) ve SMS doğrulama kesinlikle otomatik yapılmayacak; yalnızca takip, bildirim ve saat kutusunu seçili açma yapılacak.

## Arayüz ve Veri Yapısı (`dashboard.html`, `style.css`, `dashboard.js`)
- Eklenti simgesine tıklandığında popup değil, yeni sekmede tam ekran `dashboard.html` açılacak.
- İlk açılışta yalnızca yerel `Ad Soyad` isteyen basit bir profil ekranı çıkacak (üst bardan düzenlenebilir).
- **Üst Bar:** Başlık, canlı plaka arama kutusu (yazdıkça sol listeyi filtreler ve ilk eşleşeni sağda açar), `+ Yeni Araç Ekle` butonu ve `Profil` butonu.
- **Yeni Araç Ekleme:** Plaka (örn: `41 SRL 581`), Kapı (`Hamzabeyli` / `Cilvegözü`), Hedef Tarih (tüm gün taranır, saat aralığı yok) ve Notlar/Araç Bilgileri.
- **Sol Panel (%30, kaydırılabilir):** Araç kartları (Plaka, Kapı, Tarih) ve durum göstergesi (gün içinde en az 1 boş saat varsa **Yeşil**, yoksa **Kırmızı**).
- **Sağ Panel (%70):**
  - Başlık: Seçili plaka, kapı ve tarih.
  - Orta alan: O güne ait 30 dakikalık 48 saat kutucuğu (**Kırmızı:** Dolu, **Yeşil:** Boş ve tıklanabilir, **Sarı:** Kullanıcının şu an açtığı saat).
  - Alt alan: Seçili aracın **Notlar / Araç Bilgileri** kutusu (yanında tek tıkla kopyalama butonu ve anlık otomatik kaydetme).

## Arka Plan Motoru ve Bildirimler (`background.js`)
- `chrome.alarms` ile ortalama her 1 dakikada bir (+5 ile +15 sn rastgele gecikmeyle) takipteki benzersiz `Kapı + Tarih` kombinasyonlarını kontrol et.
- Yeni taramayı önceki kayıtla karşılaştır (Diff): İptalden boşa düşen saatleri ve kayan takvimde yeni açılan günleri yakala.
- **Boşluk Bildirimi:** Ana sekme kapalı olsa bile `chrome.notifications` ile *"[Plaka] için boş X randevu var, git"* bildirimi gönder; tıklanınca `dashboard.html` ilgili araç seçili açılsın.
- **Ertesi Gün Bildirimi:** Kayıtlı günde randevu alınamayan araç için gün sonunda *"Yeni güne randevu ister misin?"* bildirimi `Kabul` ve `Red` butonlarıyla çıksın; `Kabul` denirse hedef tarih otomatik `+1 gün` güncellensin.

## Güvenli Saat Seçici (`content.js`)
- Sağ panelde yeşil bir saate tıklandığında o kutu **Sarı** duruma geçer ve `tirparklari.com.tr` ilgili kapı sekmesi açılır.
- `content.js` yalnızca hedeflenen tarih ve saat kutucuğunu seçer; başka hiçbir alana dokunmaz.

```
tir-randevu-takip/
├── PROJE_PLANI.md      # Antigravity'nin rehber olarak okuyacağı teknik şartname
├── manifest.json       # Manifest V3 izinleri (storage, alarms, notifications, tabs)
├── dashboard.html      # İki panelli tam ekran arayüz (sol liste, sağ saatler ve notlar)
├── style.css           # Harici CDN olmadan saf CSS tasarım ve kırmızı/yeşil/sarı renk kodları
├── dashboard.js        # Yerel profil, plaka/not kayıt, canlı arama ve saat tıklama mantığı
├── background.js       # Arka plan tarama (chrome.alarms), fark (diff) motoru ve bildirimler
├── content.js          # tirparklari.com.tr sayfasında yalnızca tarih ve saat seçen betik
└── icons/              # 16x16, 48x48 ve 128x128 px eklenti simgeleri
```
