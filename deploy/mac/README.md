# ติดตั้ง StageVox บน Mac mini

ติดตั้งที่ Mac mini เครื่องเดียว เครื่องอื่นเปิด https://karaoke.nawapat.tech ได้เลย

## 1. ตั้งค่า Firebase (ครั้งเดียว)

ใน [Firebase Console](https://console.firebase.google.com/project/asymmetric-density-r5zxv/authentication/providers) → Authentication

- **Sign-in method** → Add new provider → **Anonymous** → Enable (ให้แขกเข้าห้องด้วยชื่อเล่น)
- **Settings → Authorized domains** → Add domain → `karaoke.nawapat.tech` (ให้ล็อกอิน Google บนโดเมนนี้ได้)

## 2. ติดตั้ง

ต้องมี [Homebrew](https://brew.sh) ก่อน แล้วเปิด Terminal บน Mac mini

```bash
git clone https://github.com/empire0077/stagevox-karaoke.git ~/stagevox-karaoke
```

```bash
~/stagevox-karaoke/deploy/mac/install.sh
```

ระหว่างติดตั้ง เบราว์เซอร์จะเปิดให้ล็อกอิน Cloudflare และเลือก `nawapat.tech` จากนั้น Terminal จะถามรหัสผ่าน Mac

## อัปเดต

```bash
cd ~/stagevox-karaoke && git pull && ./deploy/mac/install.sh
```

## Firestore rules (แนะนำ)

กันไม่ให้แขกที่ไม่ได้ล็อกอิน Google เปิดห้องเอง

```bash
cd ~/stagevox-karaoke && npx firebase-tools login && npx firebase-tools deploy --only firestore:rules --project asymmetric-density-r5zxv
```

## เมื่อมีปัญหา

- Log อยู่ที่ `~/Library/Logs/StageVox/` (`ai.log`, `web.log`, `tunnel.log`)
- หยุดบริการ: `~/stagevox-karaoke/deploy/mac/uninstall.sh`
- ไมค์มือถือต่อไม่ติด: ให้มือถือกับเครื่องที่เปิดเว็บใช้ Wi-Fi เดียวกัน

## ขีดจำกัด

ทุกห้องใช้ Mac mini เครื่องเดียวกันตัดเสียง จึงจำกัดบัญชีละ 3 เพลงในคิวรอและ 40 เพลงใหม่ต่อชั่วโมง เพลงยาวไม่เกิน 15 นาที
เพลงที่ตัดแล้วเก็บไว้ใช้ซ้ำไม่เกิน 20 GB เพลงที่ไม่ได้เล่นนานสุดถูกลบก่อน
