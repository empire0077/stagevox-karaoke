# StageVox Local AI Helper (Demucs AI Vocal Separator)

ตัวช่วยรันบนคอมพิวเตอร์ของคุณ เพื่อให้เว็บ **StageVox Karaoke** แยกเสียงร้องด้วย **AI (Meta Demucs `htdemucs` ผ่าน `demucs-infer` รองรับ Python 3.10–3.13+ และ PyTorch 2.x)** ได้เนียนเกือบ **100%** โดยเสียงกลอง สแนร์ เบส และกีตาร์อยู่ครบทั้งหมด และใช้งานบน **หน้าเว็บเดียว ไม่ต้องเปิด 2 แท็บ**

## สิ่งที่ต้องมีบนเครื่อง
1. **Python 3.10–3.13+** (https://www.python.org/)
2. **FFmpeg**:
   - **Windows:** เปิด PowerShell แล้วรัน `winget install Gyan.FFmpeg` (แล้วปิดเปิดหน้าต่างใหม่)
   - **macOS:** `brew install ffmpeg`
   - **Linux:** `sudo apt install ffmpeg`

## วิธีเปิดใช้งาน
- **Windows:** ดับเบิลคลิกไฟล์ `start.bat`
- **macOS / Linux:**
  ```bash
  chmod +x start.sh
  ./start.sh
  ```

ครั้งแรกจะดาวน์โหลดโมเดล AI (`htdemucs`, ~80 MB) ให้อัตโนมัติ เมื่อเห็นข้อความ:
`[StageVox AI Helper] Starting on http://127.0.0.1:8765`

ให้กลับไปที่หน้าเว็บ **StageVox Karaoke** แล้วกดปุ่ม **"เชื่อม AI ตัดเสียงเนียน 100%"** ได้เลยครับ!

- เพลงที่เคยแยกเสียงแล้วจะถูกเก็บแคชไว้ในโฟลเดอร์ `cache/` เล่นซ้ำครั้งถัดไปได้ทันทีโดยไม่ต้องรอ
- ระบบจะแยกเสียงเพลงถัดไปในคิวรอไว้ล่วงหน้าอัตโนมัติระหว่างที่คุณกำลังร้องเพลงปัจจุบัน
