const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const MAX_IMAGES = 12
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 32 * 1024 * 1024

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('无法读取图片文件：' + file.name))
    reader.onload = () => resolve(String(reader.result || ''))
    reader.readAsDataURL(file)
  })
}

export async function readCreateImageFiles(fileList) {
  const files = Array.from(fileList || [])
  if (!files.length) throw new Error('请至少选择一张商品图片')
  if (files.length > MAX_IMAGES) throw new Error('一次最多上传 ' + MAX_IMAGES + ' 张图片')
  const total = files.reduce((sum, file) => sum + file.size, 0)
  if (total > MAX_TOTAL_BYTES) throw new Error('图片总大小不能超过 32 MiB')
  const images = [], items = []
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_IMAGE_BYTES) throw new Error(file.name + ' 必须为 1 字节至 8 MiB 的图片')
    const dataUrl = await readAsDataUrl(file)
    const match = /^data:([^;]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(dataUrl)
    if (!match) throw new Error(file.name + ' 无法编码为图片数据')
    const id = 'image-' + (index + 1)
    images.push({ id, dataBase64: match[2] })
    items.push({ id, name: file.name, size: file.size, type: match[1] })
  }
  return { images, items }
}

export function renderCreateScreen({ items = [], loading = false, error = null } = {}) {
  const rows = items.length ? '<div class="uploadlist">' + items.map((item) => '<div class="uploaditem"><span><strong>' + esc(item.name) + '</strong><small>' + esc(item.id) + ' · ' + esc(item.type) + ' · ' + (item.size / 1024 / 1024).toFixed(2) + ' MiB</small></span><span class="badge">待上传</span></div>').join('') + '</div>' : '<div class="uploadzone"><strong>选择商品原图</strong><p>支持 PNG、JPEG、WebP、GIF；图片将上传到受控任务目录，不填写本地路径。</p></div>'
  return '<div class="topline"><div><h2>新建任务</h2><p class="hint">上传 1–12 张商品原图，宿主会验证图片字节并创建已签名任务。</p></div></div>' + (error ? '<div class="notice error">' + esc(error) + '</div>' : '') + '<div class="field"><label for="taskImages">商品图片</label><input id="taskImages" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple' + (loading ? ' disabled' : '') + '></div>' + rows + '<div class="uploadlimits">单张不超过 8 MiB，总计不超过 32 MiB；最多 12 张。创建成功后才会进入方向对比，不会自动生成图片。</div><div class="actions"><button class="btn" id="createTask"' + (loading ? ' disabled' : '') + '>' + (loading ? '正在创建任务…' : '上传并创建任务') + '</button><span class="status">' + (items.length ? '已选择 ' + items.length + ' 张图片' : '尚未选择图片') + '</span></div>'
}
