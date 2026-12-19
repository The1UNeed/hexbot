/** Read the drop while the browser still grants access to its items. A folder's
 * File is only a placeholder, so keep its entry and read the children instead. */
export async function droppedFiles(transfer: DataTransfer) {
  const listed = Array.from(transfer.files ?? [])
  const items = Array.from(transfer.items ?? []).filter(item => item.kind === 'file')

  const roots = items.map((item, index) => {
    try {
      const entry = item.webkitGetAsEntry?.()

      return entry?.isDirectory ? entry : (item.getAsFile?.() ?? listed[index] ?? entry)
    } catch {
      return listed[index]
    }
  })

  if (!roots.length) {
    return { files: listed, refused: null }
  }

  const files: File[] = []
  let refused: string | null = null

  async function visit(entry: FileSystemEntry) {
    try {
      if (entry.isFile) {
        const source = entry as FileSystemFileEntry
        files.push(await new Promise<File>((resolve, reject) => source.file(resolve, reject)))

        return
      }

      const reader = (entry as FileSystemDirectoryEntry).createReader()

      // Chromium returns a directory in batches. Only an empty batch ends it.
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, reject)
        )

        if (!batch.length) {
          return
        }

        for (const child of batch) {
          // Don't pick up .env, .git or other hidden entries inside a folder.
          if (!child.name.startsWith('.')) {
            await visit(child)
          }
        }
      }
    } catch {
      refused ??= `Could not read ${entry.name}. Check its permissions and try again.`
    }
  }

  for (const root of roots) {
    if (!root) {
      refused ??= 'Could not read a dropped file. Try attaching it with +.'
    } else if ('isDirectory' in root) {
      const before = files.length
      await visit(root)

      if (files.length === before) {
        refused ??= `No files to attach in ${root.name}.`
      }
    } else {
      files.push(root)
    }
  }

  return { files, refused }
}
