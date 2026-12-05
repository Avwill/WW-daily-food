import { API_BASE_URL } from './config.js';

const byId = (id) => document.getElementById(id);
const labelForm = byId('label-form');
const entryForm = byId('entry-form');
const imageInput = byId('image');
const format = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const fields = ['energy', 'protein', 'fat', 'carbs'];
const apiFields = { basis: 'basis', 'energy.value': 'energy', 'energy.unit': 'energyUnit', proteinG: 'protein', fatG: 'fat', carbsG: 'carbs' };

let database;
let imageRevision = 0;
let previewUrl;
let pendingRecognition;
let confirmedLabel;
let entryDate;
let entryId;
let saving = false;

function recognitionUrl() {
  if (!API_BASE_URL && window.location.hostname.endsWith('.github.io')) {
    throw new Error('识别服务尚未配置，请手动填写。');
  }
  const base = API_BASE_URL || window.location.origin;
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new Error('识别服务地址无效，请手动填写。');
  }
  if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)
    || (window.location.protocol === 'https:' && url.protocol !== 'https:')) {
    throw new Error('识别服务地址无效，请手动填写。');
  }
  return new URL('/api/labels/recognize', url.origin).href;
}

function localDate(date = new Date()) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function displayDate(value) {
  const [year, month, day] = value.split('-').map(Number);
  return `${year} 年 ${month} 月 ${day} 日`;
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('daily-nutrition', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('records', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('数据库升级被其他页面阻止'));
  });
}

function recordsFor(date) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('records', 'readonly');
    const request = transaction.objectStore('records').getAll();
    transaction.oncomplete = () => resolve(request.result.filter((record) => record.date === date));
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('读取已中止'));
  });
}

function saveRecord(record) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('records', 'readwrite');
    const store = transaction.objectStore('records');
    const lookup = store.get(record.id);
    lookup.onsuccess = () => {
      if (!lookup.result) store.add(record);
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('保存已中止'));
  });
}

function valuesFor(label, amount) {
  const ratio = amount / 100;
  const energyKcal = label.energy.unit === 'kJ' ? label.energy.value / 4.184 : label.energy.value;
  return {
    energyKcal: energyKcal * ratio,
    proteinG: label.proteinG * ratio,
    fatG: label.fatG * ratio,
    carbsG: label.carbsG * ratio,
  };
}

function showValues(prefix, intake) {
  byId(`${prefix}-energy`).textContent = format.format(intake.energyKcal);
  byId(`${prefix}-protein`).textContent = `${format.format(intake.proteinG)} g`;
  byId(`${prefix}-fat`).textContent = `${format.format(intake.fatG)} g`;
  byId(`${prefix}-carbs`).textContent = `${format.format(intake.carbsG)} g`;
}

function updatePreview() {
  const amount = byId('amount').valueAsNumber;
  const valid = confirmedLabel && Number.isFinite(amount) && amount >= 0.01;
  const intake = valid ? valuesFor(confirmedLabel, amount) : { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0 };
  showValues('entry', intake);
  byId('save').disabled = !valid || !database || saving;
}

async function renderToday() {
  const today = localDate();
  byId('today-date').textContent = displayDate(today);
  const records = await recordsFor(today);
  const totals = { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0 };
  for (const record of records) {
    for (const key of Object.keys(totals)) totals[key] += record.intake[key];
  }
  showValues('total', totals);
  byId('record-count').textContent = `${records.length} 笔`;
  const container = byId('records');
  container.replaceChildren();
  if (!records.length) {
    const empty = document.createElement('p');
    empty.className = 'note';
    empty.textContent = '今天暂无记录。';
    container.append(empty);
    return;
  }
  for (const record of records.reverse()) {
    const row = document.createElement('div');
    const name = document.createElement('strong');
    const detail = document.createElement('span');
    row.className = 'record';
    name.textContent = record.foodName;
    detail.textContent = `${format.format(record.amountG)} g · ${format.format(record.intake.energyKcal)} kcal`;
    row.append(name, detail);
    container.append(row);
  }
}

function clearReview() {
  document.querySelectorAll('[data-error]').forEach((element) => { element.textContent = ''; });
}

function resetEntry() {
  imageRevision += 1;
  pendingRecognition?.abort();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
  imageInput.value = '';
  byId('preview').hidden = true;
  byId('preview').removeAttribute('src');
  byId('photo-placeholder').hidden = false;
  byId('recognize').disabled = true;
  byId('recognition-status').textContent = '选择图片后可识别，也可以对照包装手动填写。';
  labelForm.reset();
  clearReview();
  confirmedLabel = undefined;
  entryDate = undefined;
  entryId = undefined;
  byId('entry-name').value = '请先确认标签';
  byId('entry-date').textContent = '确认标签后开始记录';
  byId('amount').value = '';
  byId('amount').disabled = true;
  byId('entry-status').textContent = '';
  updatePreview();
}

byId('new-entry').addEventListener('click', () => {
  if (saving) return;
  resetEntry();
  byId('scan-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

imageInput.addEventListener('change', () => {
  imageRevision += 1;
  pendingRecognition?.abort();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
  labelForm.reset();
  clearReview();
  confirmedLabel = undefined;
  entryDate = undefined;
  entryId = undefined;
  byId('entry-name').value = '请先确认标签';
  byId('entry-date').textContent = '确认标签后开始记录';
  byId('amount').value = '';
  byId('amount').disabled = true;
  byId('entry-status').textContent = '';
  updatePreview();
  const file = imageInput.files[0];
  byId('preview').hidden = !file;
  byId('photo-placeholder').hidden = Boolean(file);
  byId('recognize').disabled = !file;
  if (file) {
    previewUrl = URL.createObjectURL(file);
    byId('preview').src = previewUrl;
    byId('recognition-status').textContent = '请识别标签，或对照图片手动填写。';
  }
});

byId('preview').addEventListener('error', () => {
  byId('recognition-status').textContent = '图片无法预览，请重新选择。';
});

byId('recognize').addEventListener('click', async () => {
  const file = imageInput.files[0];
  if (!file) return;
  pendingRecognition?.abort();
  const controller = new AbortController();
  pendingRecognition = controller;
  const revision = ++imageRevision;
  const original = Object.fromEntries(Object.values(apiFields).map((field) => [field, labelForm.elements[field].value]));
  const data = new FormData();
  data.append('image', file);
  byId('recognize').disabled = true;
  byId('recognition-status').textContent = '正在识别，请稍候…';
  try {
    const response = await fetch(recognitionUrl(), { method: 'POST', body: data, signal: controller.signal });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || '识别失败，请重试或手动填写。');
    if (revision !== imageRevision) return;
    clearReview();
    const values = {
      basis: result.basis?.amount, energy: result.energy?.value, energyUnit: result.energy?.unit,
      protein: result.proteinG, fat: result.fatG, carbs: result.carbsG,
    };
    for (const [field, value] of Object.entries(values)) {
      if (labelForm.elements[field].value === original[field]) labelForm.elements[field].value = value ?? '';
    }
    for (const item of result.reviewFields || []) {
      const fieldName = apiFields[item.field];
      if (!fieldName || labelForm.elements[fieldName].value !== '') continue;
      const element = document.querySelector(`[data-error="${item.field}"]`);
      if (element) element.textContent = `待核对：${item.reason}`;
    }
    byId('recognition-status').textContent = result.status === 'unsupported_basis'
      ? '未找到每 100 克的标签，请核对图片或更换图片。'
      : result.status === 'complete' ? '识别完成，请对照包装核对所有字段。' : '部分字段需要核对，请对照包装补充。';
  } catch (error) {
    if (revision !== imageRevision || error.name === 'AbortError') return;
    byId('recognition-status').textContent = error instanceof TypeError
      ? '无法连接识别服务，请重试或手动填写。'
      : error.message || '识别失败，请重试或手动填写。';
  } finally {
    if (revision === imageRevision) {
      pendingRecognition = undefined;
      byId('recognize').disabled = false;
    }
  }
});

labelForm.addEventListener('input', (event) => {
  const key = Object.keys(apiFields).find((field) => apiFields[field] === event.target.name);
  const note = key && document.querySelector(`[data-error="${key}"]`);
  if (note) note.textContent = '';
});

labelForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (saving) return;
  if (!labelForm.reportValidity()) return;
  const name = labelForm.elements.foodName.value.trim();
  if (!name) {
    labelForm.elements.foodName.setCustomValidity('请填写食品名称。');
    labelForm.elements.foodName.reportValidity();
    labelForm.elements.foodName.setCustomValidity('');
    return;
  }
  const numbers = Object.fromEntries(fields.map((field) => [field, labelForm.elements[field].valueAsNumber]));
  if (labelForm.elements.basis.valueAsNumber !== 100 || Object.values(numbers).some((value) => !Number.isFinite(value) || value < 0)) return;
  imageRevision += 1;
  pendingRecognition?.abort();
  pendingRecognition = undefined;
  byId('recognize').disabled = !imageInput.files[0];
  byId('recognition-status').textContent = '标签已确认，可以录入食用量。';
  confirmedLabel = {
    name,
    basis: { amount: 100, unit: 'g' },
    energy: { value: numbers.energy, unit: labelForm.elements.energyUnit.value },
    proteinG: numbers.protein, fatG: numbers.fat, carbsG: numbers.carbs,
  };
  entryDate = localDate();
  entryId = crypto.randomUUID();
  byId('entry-name').value = name;
  byId('entry-date').textContent = `记录日期 · ${displayDate(entryDate)}`;
  byId('amount').disabled = false;
  byId('entry-status').textContent = '';
  updatePreview();
  byId('entry-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
  byId('amount').focus({ preventScroll: true });
});

byId('amount').addEventListener('input', updatePreview);
entryForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (saving || !confirmedLabel || !database || !entryForm.reportValidity()) return;
  const amount = byId('amount').valueAsNumber;
  if (!Number.isFinite(amount) || amount < 0.01) return;
  const { name, ...snapshot } = confirmedLabel;
  const record = { id: entryId, date: entryDate, foodName: name, amountG: amount, labelSnapshot: snapshot, intake: valuesFor(confirmedLabel, amount) };
  saving = true;
  byId('new-entry').disabled = true;
  imageInput.disabled = true;
  byId('recognize').disabled = true;
  updatePreview();
  byId('entry-status').textContent = '正在保存…';
  try {
    await saveRecord(record);
    confirmedLabel = undefined;
    byId('amount').disabled = true;
    byId('entry-status').textContent = `已保存 ${displayDate(record.date)} 的记录。`;
    try {
      await renderToday();
      byId('storage-status').textContent = '';
      byId('stats-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch {
      byId('storage-status').textContent = '记录已保存，但统计读取失败。请刷新页面重试。';
    }
  } catch {
    byId('entry-status').textContent = '保存失败，输入已保留，请重试。';
  } finally {
    saving = false;
    byId('new-entry').disabled = false;
    imageInput.disabled = false;
    byId('recognize').disabled = !imageInput.files[0];
    updatePreview();
  }
});

async function start() {
  try {
    database = await openDatabase();
    await renderToday();
  } catch {
    byId('today-date').textContent = displayDate(localDate());
    byId('storage-status').textContent = '无法使用浏览器存储，请检查浏览器设置后刷新重试。';
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && database) renderToday().catch(() => {
    byId('storage-status').textContent = '统计读取失败，请刷新页面重试。';
  });
});

start();
