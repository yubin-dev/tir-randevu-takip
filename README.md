# Tır Parkı Randevu Takip (Chrome Eklentisi)

Hamzabeyli ve Cilvegözü sınır kapıları için `tirparklari.com.tr` üzerindeki canlı randevu müsaitliğini izleyen, `0 → 1` durum değişikliği bildirimleri üreten, gece `00:00:02` yeni gün kontrolü yapan ve kullanıcı bir boş saate tıkladığında yalnızca tarih/saat kutusunu seçen Manifest V3 Chrome eklentisi.

## Özellikler

- **Tam Ekran Takip Paneli (`dashboard.html`)**: Araç listesi (%30 sol panel), 00:00–24:00 arası 30 dakikalık 48 randevu dilimi (%70 sağ panel) ve araç bazlı dorse/şoför/telefon/not kartı.
- **Durum Değişikliği (`0 → 1`) Bildirim Motoru**: Aynı boş saatler için tekrar eden bildirimleri (`lastNotifiedSignature` + 5 dk slot soğuma süresi) engeller; yeni slot veya yeni gün açılışında masaüstü bildirimi verir.
- **`00:00:02` Yeni Gün Kontrolü**: Kayan takvimde yeni açılan ufuk günleri (+3 / +4 gün) her gece `00:00:02` itibarıyla kontrol eder.
- **Gün Sonu Devri (Kabul / Red)**: Boş randevusu kalmamış araçlarda ertesi güne geçiş bildirimi sunar.
- **Kademeli Hız Sınırı (429 / 403) Koruması**: İstekler arası ≥2 sn bekleme, tazelik önbelleği ve `90 sn → 3 dk → 5 dk` kademeli duraklatma uygular.
- **Güvenli Saat Seçici (`content.js`)**: Panelden açılan sekmede yalnızca hedeflenen tarih sekmesini ve saat dilimini tıklar.
- **Test & Tanılama Araçları**: Çevrimdışı slot/bildirim simülasyonu, canlı seçici testi ve arka plan olay günlüğü.

## Güvenlik ve Etik Sınırlar

- Form alanlarına (**plaka, dorse, MRN, T1, TC kimlik, telefon**) müdahale edilmez veya otomatik doldurma yapılmaz.
- **SMS doğrulama** veya **Cloudflare Turnstile** (`#sayfaKutu`) kapılarına dokunulmaz; doğrulama kutusu algılandığında yardımcı seçici anında durur ve kullanıcıyı uyarır.
- Tüm veriler (`userProfile`, `vehicles`, `slotSchedules`, `openedSlots`, `scanLog`) yalnızca yerel `chrome.storage.local` üzerinde tutulur; üçüncü taraf sunucu veya harici CDN kullanılmaz.

## Chrome'a Kurulum

1. Bu depoyu bilgisayarınıza indirin veya klonlayın.
2. Chrome adres çubuğuna `chrome://extensions` yazın.
3. Sağ üstten **Geliştirici modu (Developer mode)** anahtarını açın.
4. **Paketlenmemiş öğe yükle (Load unpacked)** butonuna tıklayıp bu proje klasörünü seçin.
5. Araç çubuğundaki eklenti ikonuna tıklayarak takip panelini açın.

## Klasör Yapısı

```text
tir-randevu-takip/
├── manifest.json       # Manifest V3 yapılandırması (storage, tabs, alarms, notifications)
├── background.js       # Arka plan tarama motoru, diff/anti-spam, 00:00 cron, mesaj API
├── content.js          # /randevu/al sayfası için yalnızca tarih/saat tıklayan güvenli seçici
├── dashboard.html      # Tam ekran kontrol paneli arayüzü
├── style.css           # Saf CSS koyu tema tasarımı (harici kütüphane yok)
├── dashboard.js        # Panel durum yönetimi, canlı arama, notlar ve test modalı
├── PROJE_PLANI.md      # Aşama planı ve teknik spesifikasyon
├── icons/              # 16x16, 48x48 ve 128x128 eklenti ikonları
└── tests/
    ├── test-suite.js   # Birim testleri, senaryo simülasyonları ve DOM testleri
    ├── run-tests.ps1   # Headless Chrome test koşucusu (Windows PowerShell)
    └── run-mutations.ps1 # Otomatik mutasyon testi koşucusu
```

## Test ve Mutasyon Testi

Testler harici `node` veya `npm` kurulumu gerektirmez; Windows PowerShell 5.1 üzerinden yerel Chrome (`--headless=new`) ile çalışır.

```powershell
# Birim testleri ve senaryo simülasyonlarını çalıştır
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\run-tests.ps1

# Mutasyon testini çalıştır (kaynak dosyaları değiştirmeden geçici kopyalar üzerinde koşar)
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\run-mutations.ps1
```
