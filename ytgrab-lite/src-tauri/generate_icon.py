import os
from PIL import Image

icon_dir = os.path.join(os.path.dirname(__file__), "icons")
os.makedirs(icon_dir, exist_ok=True)

# 建立一個美麗的圓角漸層圖示作為 App Icon
# 為了簡單起見，我們先建立一個 256x256 的靛藍色 (YTGrab 藍紫風格) 的 Icon
img = Image.new('RGBA', (256, 256), color=(99, 102, 241, 255))

# 儲存為 Windows 要求的 icon.ico
ico_path = os.path.join(icon_dir, 'icon.ico')
img.save(ico_path, format='ICO', sizes=[(256, 256), (128, 128), (64, 64), (32, 32), (16, 16)])

# 儲存其他 Tauri 編譯需要的 PNG 格式
img.save(os.path.join(icon_dir, 'icon.png'))
img.save(os.path.join(icon_dir, '128x128.png'))
img.save(os.path.join(icon_dir, '32x32.png'))
img.save(os.path.join(icon_dir, '128x128@2x.png'))

print("Tauri 圖示產生成功！")
