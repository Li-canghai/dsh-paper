import { PaperRepository } from '../../lib/storage.js'
import { updateMetadata } from '../../lib/paper-metadata.js'

process.once('message', async ({ root, documentId }) => {
  try {
    const repository = new PaperRepository(root)
    const updating = updateMetadata(repository, documentId, { doi: '10.1000/new' })
      .then(value => ({ value }), error => ({ error: error.message }))
    await repository.update(() => {})
    process.send({ checkpoint: true })
    process.send(await updating, () => process.disconnect())
  } catch (error) {
    process.send({ error: error.message }, () => process.disconnect())
  }
})
