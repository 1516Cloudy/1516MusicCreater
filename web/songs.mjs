// Keep only the finished mix and its matching MIDI. A successful request can
// still be rolled back (for example, when storage quota is exhausted).
function transact(mode, operation) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('music1516.songs.v1', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('mixes');
    open.onerror = () => reject(open.error);
    open.onblocked = () => {
      // Do not apply a delayed write or deletion after reporting failure.
      open.onsuccess = () => open.result.close();
      reject(new Error('作品库正在其他窗口使用。'));
    };
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction('mixes', mode);
        const request = operation(tx.objectStore('mixes'));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        // Closing prevents new transactions, while allowing this one to finish.
        db.close();
      }
    };
  });
}

export const storeMix = (id, { wav, midi }) =>
  transact('readwrite', (store) => store.add({ wav, midi }, id));
export const deleteMix = (id) => transact('readwrite', (store) => store.delete(id));

export async function loadMix(id) {
  let data;
  try {
    data = await transact('readonly', (store) => store.get(id));
  } catch {
    throw new Error('无法读取人声作品，请检查本地存储权限后重试。');
  }
  if (!(data?.wav instanceof ArrayBuffer) || !(data?.midi instanceof ArrayBuffer)) {
    throw new Error('未找到人声混音文件，可套用歌词重新录制。');
  }
  return data;
}
