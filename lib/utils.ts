import type { ProcessingContext } from '@data-fair/lib-common-types/processings.js'
import type { LicenseMapping, OdsDataset, OdsDescriptor, ThemeMapping } from './types.ts'
import type { ODSImportProcessingConfig as ProcessingConfig } from '#types/processingConfig/index.ts'
import { mapFrequency, parseTemporal, mapThemesToTopics, mapLicense, toDate } from './mappings.ts'

import path from 'path'
import fs from 'fs'
import { promisify } from 'util'
import FormData from 'form-data'

type Retry429Opts = { log?: { warning: (msg: string) => any }, retries?: number, delayMs?: number, source?: string }

/**
 * Run an async call, retrying on HTTP 429 (Too Many Requests): both ODS and Data-Fair rate-limit
 * bursts, so we pause and retry rather than failing the whole dataset. Only 429 is retried — other
 * errors (4xx/5xx, network) are rethrown immediately. `fn` is a thunk so the request is rebuilt on
 * each attempt (important for stream/FormData bodies, which can only be consumed once). `source` is
 * only used in the warning message to name the rate-limited API.
 */
export const withRetry429 = async <T>(fn: () => Promise<T>, opts: Retry429Opts = {}): Promise<T> => {
  const { log, retries = 3, delayMs = 10000, source = "l'API ODS" } = opts
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (err: any) {
      const status = err?.status ?? err?.response?.status
      if (status !== 429 || attempt >= retries) throw err
      attempt++
      if (log) await log.warning(`429 reçu de ${source} — pause ${delayMs / 1000}s avant nouvelle tentative (${attempt}/${retries})`)
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

/**
 * GET an ODS resource with the 429 retry. Used for every ODS GET (listing, export, thumbnail,
 * similarity).
 */
export const odsGet = (
  axios: any,
  url: string,
  config?: any,
  opts: Retry429Opts = {}
): Promise<any> => withRetry429(() => axios.get(url, config), opts)

/** True when `url` has the origin of `portalUrl` (parsed, never a prefix test). */
export const isSameOrigin = (url: string, portalUrl: string): boolean => {
  try {
    return new URL(url).origin === new URL(portalUrl).origin
  } catch {
    return false
  }
}

/**
 * Return the axios instance to use for ODS calls. Without an API key the processing context's
 * axios is returned unchanged (anonymous calls, public datasets only). With a key, a thin wrapper
 * injects `Authorization: Apikey <key>` on the ODS GETs so private/restricted datasets become
 * visible. The key is only sent to the origin of the configured portal: some URLs (attachments)
 * come from the remote content and can point anywhere. The context axios is wrapped rather than
 * replaced on purpose: it carries the worker's http agents, redirect settings and retry setup, and
 * its request interceptor only attaches the Data-Fair credentials to Data-Fair URLs, so an absolute
 * ODS URL never receives them.
 */
export const createOdsAxios = (axios: any, apiKey: string | undefined, portalUrl: string): any => {
  if (!apiKey) return axios
  return {
    get: (url: string, config: any = {}) => isSameOrigin(url, portalUrl)
      ? axios.get(url, {
        ...config,
        headers: { ...config.headers, Authorization: `Apikey ${apiKey}` }
      })
      : axios.get(url, config)
  }
}

/**
 * Run a Data-Fair call with the 429 retry. Same logic as ODS, only the warning wording differs so
 * the logs make clear which API is throttling.
 */
export const dfRetry = <T>(fn: () => Promise<T>, log?: { warning: (msg: string) => any }): Promise<T> =>
  withRetry429(fn, { log, source: 'Data-Fair' })

/** Human-readable French label for the stage a dataset failed at, used in the error report. */
export const stageLabelFor = (stage: 'download' | 'upload' | 'meta'): string => {
  if (stage === 'upload') return "lors de l'upload vers Data-Fair"
  if (stage === 'meta') return 'lors de la mise à jour des métadonnées dans Data-Fair'
  return 'lors du téléchargement depuis ODS'
}

/**
 * Normalize an ODS dataset into a descriptor that abstracts over the /catalog and /shared shapes.
 * In the shared catalog every dataset_id is suffixed with `@source_domain` and the clean id lives in
 * `source_dataset`; a dataset is federated when its `source_domain` differs from `parent_domain`.
 */
export const normalizeDescriptor = (raw: OdsDataset): OdsDescriptor => {
  const def = raw.metas?.default
  const sourceDomain = def?.source_domain
  const parentDomain = def?.parent_domain
  const cleanId = def?.source_dataset || raw.dataset_id
  return {
    raw,
    fullId: raw.dataset_id,
    cleanId,
    isFederated: !!sourceDomain && !!parentDomain && sourceDomain !== parentDomain,
    sourceDomain,
    sourceDomainAddress: def?.source_domain_address,
    sourceDataset: def?.source_dataset,
  }
}

/**
 * Drop the datasets listed in the `excludedDatasets` config option.
 *
 * An entry matches a descriptor by its `fullId` (ODS dataset_id, `id@domain` in the shared catalog)
 * or by its `cleanId`, so the plain id seen in the ODS URL is enough. A clean id shared by a local
 * and a federated dataset excludes both; the full `id@domain` targets the federated one only.
 * `unmatched` lists the entries that matched no ODS dataset (typo, dataset removed at the source).
 */
export const excludeDatasets = (descriptors: OdsDescriptor[], excludedIds: string[] = []) => {
  const wanted = new Set(excludedIds.map(id => id.trim()).filter(Boolean))
  if (wanted.size === 0) return { kept: descriptors, excluded: [] as OdsDescriptor[], unmatched: [] as string[] }
  const matched = new Set<string>()
  const kept: OdsDescriptor[] = []
  const excluded: OdsDescriptor[] = []
  for (const d of descriptors) {
    const hits = [d.fullId, d.cleanId].filter(id => wanted.has(id))
    if (hits.length === 0) {
      kept.push(d)
      continue
    }
    for (const id of hits) matched.add(id)
    excluded.push(d)
  }
  return { kept, excluded, unmatched: [...wanted].filter(id => !matched.has(id)) }
}

/**
 * Resolve the Data-Fair slug to push for each descriptor, keyed by `fullId`.
 *
 * Slugs default to the clean id. When the same clean id is carried by datasets of different origins
 * (local + federated, or two federated domains), keeping the clean slug for all would make them
 * collide into a single Data-Fair dataset. So on a collision the local dataset keeps the clean slug
 * and every federated dataset involved is namespaced with its source domain — mirroring how ODS
 * itself disambiguates with the `@domain` suffix.
 */
export const resolveSlugs = (descriptors: OdsDescriptor[]): Map<string, string> => {
  const byCleanId = new Map<string, OdsDescriptor[]>()
  for (const d of descriptors) {
    const list = byCleanId.get(d.cleanId) ?? []
    list.push(d)
    byCleanId.set(d.cleanId, list)
  }

  const slugs = new Map<string, string>()
  for (const [cleanId, group] of byCleanId) {
    // fullId is unique, so any group of more than one necessarily mixes origins → it's a collision.
    const collides = group.length > 1
    for (const d of group) {
      slugs.set(d.fullId, collides && d.isFederated ? `${cleanId}-${d.sourceDomain}` : cleanId)
    }
  }
  return slugs
}

export const fetchOdsDatasets = async (
  portalUrl: string,
  axios: any,
  includeFederated = false,
  log?: { warning: (msg: string) => any }
): Promise<OdsDataset[]> => {
  const datasets: OdsDataset[] = []
  const limit = 100
  let offset = 0
  // The shared catalog adds datasets federated from partner ODS portals; the plain catalog is the
  // domain's own datasets only. Some portals have no shared source, so the /shared endpoint 404s
  // ("shared source is not available for domain …"); in that case we fall back to the local catalog.
  let scope = includeFederated ? 'shared' : 'catalog'

  while (true) {
    const apiUrl = `${portalUrl}/api/explore/v2.1/${scope}/datasets?select=exclude(alternative_exports)&limit=${limit}&offset=${offset}`
    let res
    try {
      res = await odsGet(axios, apiUrl, undefined, { log })
    } catch (err: any) {
      const status = err?.status ?? err?.response?.status
      if (scope === 'shared' && offset === 0 && status === 404) {
        // No shared source on this portal: warn and retry with the local catalog only.
        await log?.warning('Catalogue partagé indisponible sur ce portail : import des jeux de données fédérés ignoré, seul le catalogue local est utilisé.')
        scope = 'catalog'
        continue
      }
      throw err
    }
    if (!res.data || !Array.isArray(res.data.results)) throw new Error('Réponse inattendue de l\'API ODS')
    datasets.push(...res.data.results)
    if (datasets.length >= res.data.total_count || res.data.results.length < limit) break
    offset += limit
  }

  return datasets
}

/**
 * List the values of an ODS facet (theme, license, ...) for a portal (local catalog only, no
 * /shared scope). Used by the analysis to pre-fill the mapping tables directly into the config,
 * without any browser-side getItems fetch.
 */
export const fetchOdsFacetValues = async (
  portalUrl: string,
  axios: any,
  facet: string,
  log?: { warning: (msg: string) => any }
): Promise<string[]> => {
  const res = await odsGet(axios, `${portalUrl}/api/explore/v2.1/catalog/facets?facet=${facet}`, undefined, { log })
  const values = res.data?.facets?.[0]?.facets
  if (!Array.isArray(values)) return []
  return values.map((f: any) => f.value).filter((v: any) => typeof v === 'string')
}

/**
 * Index the datasets already present in Data-Fair, keyed by slug.
 *
 * Data-Fair only resolves a slug in the `/datasets/{id}` URL when called from a portal, which is
 * not our case here. The list endpoint does accept a `slug`/`slugs` filter, but one call per ODS
 * dataset would be wasteful: to find a previously imported dataset (and reuse its
 * Data-Fair-generated id) without ever pushing an id ourselves, we list the account's datasets
 * once and build a slug -> { id, modified } map. `mine=true` restricts the
 * listing to the processing's own account: without it every public dataset of the platform is
 * listed, and a dataset of another owner sharing a slug would be targeted for the update.
 */
export type ExistingDataset = {
  id: string
  modified?: string
  owner?: { type?: string, id?: string, name?: string, department?: string }
  publicationSites?: string[]
  isMetaOnly?: boolean
  attachments?: DFAttachment[]
}

export const fetchExistingDatasetsBySlug = async (axios: any, log?: { warning: (msg: string) => any }): Promise<Map<string, ExistingDataset>> => {
  const bySlug = new Map<string, ExistingDataset>()
  const size = 1000
  let page = 1

  // owner + publicationSites are selected so the "publish" / "make public" actions can be applied
  // on the skip path (unchanged datasets) without an extra GET per dataset.
  while (true) {
    const res = await dfRetry(() => axios.get(`api/v1/datasets?mine=true&size=${size}&page=${page}&select=id,slug,modified,owner,publicationSites,isMetaOnly,attachments`), log)
    const results = res.data?.results ?? []
    for (const ds of results) {
      if (ds.slug) bySlug.set(ds.slug, { id: ds.id, modified: ds.modified, owner: ds.owner, publicationSites: ds.publicationSites, isMetaOnly: ds.isMetaOnly, attachments: ds.attachments })
    }
    const count = res.data?.count ?? 0
    if (results.length < size || page * size >= count) break
    page++
  }

  return bySlug
}

type Owner = { type?: string, id?: string, name?: string, department?: string }

/**
 * Permissions equivalent to the Data-Fair UI "anyone can read" + "organization contributors can
 * update anything except breaking changes" (contribWriteNoBreaking), for a file dataset.
 * Mirrors ui-legacy/public/components/permissions.vue (setters `visibility` and `contribProfile`).
 */
export const buildPublicPermissions = (owner: Owner): any[] => {
  const publicRead = { operations: [], classes: ['list', 'read'] }
  if (owner.type !== 'organization' || !owner.id) {
    // user-owned (or unknown owner): only the public read entry is meaningful
    return [publicRead]
  }
  return [
    {
      type: 'organization',
      id: owner.id,
      department: owner.department || '-',
      name: owner.name,
      roles: ['contrib'],
      operations: ['writeData', 'cancelDraft', 'writeDescription', 'postMetadataAttachment', 'deleteMetadataAttachment'],
      classes: []
    },
    {
      type: 'organization',
      id: owner.id,
      name: owner.name,
      roles: ['contrib'],
      operations: [],
      classes: ['list', 'read', 'readAdvanced']
    },
    publicRead
  ]
}

// A permission entry we manage through the "make public" action: the public read entry, or any
// owner-organization entry. These are stripped before re-applying ours, so re-runs don't duplicate
// them while permissions set on other entities are preserved.
const isManagedPermission = (p: any, owner: Owner): boolean => {
  const isPublicRead = !p.type && (p.classes ?? []).includes('read')
  const isOwnerOrg = p.type === 'organization' && owner.type === 'organization' && p.id === owner.id
  return isPublicRead || isOwnerOrg
}

/**
 * Apply the one-shot "publish on a portal" and "make public" actions to a single dataset.
 * Errors are logged but never interrupt the import.
 */
export const applyExposure = async (
  axios: any,
  log: any,
  dataset: { id: string, owner?: Owner, publicationSites?: string[] },
  opts: { publicationSite?: string | null, makePublic?: boolean }
): Promise<void> => {
  const { id } = dataset

  // Publish on a portal — read-before-write merge: pushing publicationSites overwrites the whole
  // list, so we must keep the existing publications and only add the selected one.
  if (opts.publicationSite) {
    try {
      const current = Array.isArray(dataset.publicationSites) ? dataset.publicationSites : []
      if (!current.includes(opts.publicationSite)) {
        await dfRetry(() => axios.patch(`api/v1/datasets/${id}`, { publicationSites: [...current, opts.publicationSite] }), log)
      }
    } catch (err: any) {
      const detail = err.response?.data
      await log.error(`Erreur lors de la publication sur le portail pour ${id}: ${err.message}`, typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : '')
    }
  }

  // Make public — fetch current permissions, strip the ones we manage, re-apply ours, PUT.
  if (opts.makePublic) {
    try {
      const owner = dataset.owner ?? {}
      const current = (await dfRetry(() => axios.get(`api/v1/datasets/${id}/permissions`), log)).data ?? []
      const kept = (Array.isArray(current) ? current : []).filter((p: any) => !isManagedPermission(p, owner))
      await dfRetry(() => axios.put(`api/v1/datasets/${id}/permissions`, [...kept, ...buildPublicPermissions(owner)]), log)
    } catch (err: any) {
      const detail = err.response?.data
      await log.error(`Erreur lors de la mise en public pour ${id}: ${err.message}`, typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : '')
    }
  }
}

export const getMetadata = (
  descriptor: OdsDescriptor,
  slug: string,
  portalUrl: string,
  themesMapping?: ThemeMapping[],
  licensesMapping?: LicenseMapping[]
): Record<string, any> => {
  const odsDataset = descriptor.raw
  const dataset: Record<string, any> = {
    slug,
    title: odsDataset.metas?.default?.title ?? '',
    description: odsDataset.metas?.default?.description ?? '',
    keywords: odsDataset.metas?.default?.keyword ?? [],
    analysis: { escapeKeyAlgorithm: 'compat-ods' },
  }

  if (descriptor.isFederated && descriptor.sourceDomainAddress && descriptor.sourceDataset) {
    // Federated dataset: the provenance is the dataset's page on the portal it is federated from.
    dataset.origin = `https://${descriptor.sourceDomainAddress}/explore/dataset/${descriptor.sourceDataset}/`
  } else {
    // Origin is set only if ODS exposes an explicit source reference. The processing is meant
    // for migrations, so the ODS portal URL itself is not the provenance.
    const references = odsDataset.metas?.default?.references
    const referencesStr = Array.isArray(references) ? references.find(r => typeof r === 'string' && /^https?:\/\//.test(r)) : references
    if (typeof referencesStr === 'string' && /^https?:\/\//.test(referencesStr)) {
      dataset.origin = referencesStr
    }
  }

  const license = mapLicense(
    odsDataset.metas?.default?.license,
    odsDataset.metas?.default?.license_url,
    licensesMapping
  )
  if (license) dataset.license = license

  // Topics
  const topics = mapThemesToTopics(odsDataset.metas?.default?.theme, themesMapping)
  if (topics) dataset.topics = topics

  // Modified date — Data-Fair expects format "date" (YYYY-MM-DD), ODS provides ISO datetime
  const modified = toDate(odsDataset.metas?.default?.modified || odsDataset.metas?.default?.metadata_processed)
  if (modified) dataset.modified = modified

  // DCAT metadata
  const dcat = odsDataset.metas?.dcat
  if (dcat) {
    if (dcat.spatial) dataset.spatial = dcat.spatial
    const temporal = parseTemporal(dcat.temporal)
    if (temporal) dataset.temporal = temporal
    const frequency = mapFrequency(dcat.accrualperiodicity)
    if (frequency) dataset.frequency = frequency
    if (dcat.creator) dataset.creator = dcat.creator
  }

  // Image is handled after dataset creation (try ODS thumbnail, attach to Data-Fair if hosted on ODS)

  // Schema
  const fields = odsDataset.fields || []
  const containsGeoShape = fields.some((field) => field.type === 'geo_shape')
  dataset.schema = fields.map((OdsField) => {
    const geoFormat: { [key: string]: any } = {}
    if (OdsField.type === 'geo_point_2d' && !containsGeoShape) {
      geoFormat['x-refersTo'] = 'http://www.w3.org/2003/01/geo/wgs84_pos#lat_long'
    } else if (OdsField.type === 'geo_shape') {
      geoFormat['x-refersTo'] = 'https://purl.org/geojson/vocab#geometry'
    }
    return {
      key: OdsField.name,
      description: OdsField.description ?? '',
      title: OdsField.label,
      ...geoFormat,
    }
  })

  return dataset
}

export const downloadCSV = async (descriptor: OdsDescriptor, context: ProcessingContext<ProcessingConfig>): Promise<string> => {
  const { processingConfig: { url: portalUrl }, axios, log, tmpDir } = context

  // Federated datasets 404 on /catalog (the @domain-suffixed id only exists in the shared catalog),
  // so they must be exported through /shared. Local datasets keep the proven /catalog export.
  const url = descriptor.isFederated
    ? `${portalUrl}/api/explore/v2.1/shared/datasets/${descriptor.fullId}/exports/csv?compressed=true`
    : `${portalUrl}/api/explore/v2.1/catalog/datasets/${descriptor.cleanId}/exports/csv?compressed=true`
  // the id comes from the remote portal, it must not leave the tmp directory
  const destFile = path.join(tmpDir, path.basename(`${descriptor.cleanId}.csv.gz`))
  const writer = fs.createWriteStream(destFile)

  try {
    const response = await odsGet(axios, url, { responseType: 'stream' }, { log })

    let downloadedBytes = 0
    await log.task(`Téléchargement ${descriptor.cleanId}`)

    const logInterval = 500 // ms
    let lastLogged = Date.now()

    response.data.on('data', (chunk: any) => {
      downloadedBytes += chunk.length
      const now = Date.now()
      if (now - lastLogged > logInterval) {
        lastLogged = now
        log.progress(`Téléchargement ${descriptor.cleanId}`, downloadedBytes, NaN)
      }
    })

    response.data.pipe(writer)

    const filePath = await new Promise<string>((resolve, reject) => {
      writer.on('finish', () => resolve(destFile))
      writer.on('error', (err: any) => {
        fs.unlink(destFile, () => { })
        reject(err)
      })

      response.data.on('error', (err: any) => {
        fs.unlink(destFile, () => { })
        reject(err)
      })
    })

    const stats = fs.statSync(destFile)
    await log.progress(`Téléchargement ${descriptor.cleanId}`, stats.size, stats.size)

    return filePath
  } catch (error: any) {
    console.error('Erreur lors de la récupération du dataset ODS (stream)', error)
    await log.error('Erreur lors de la récupération du dataset ODS (stream)', error instanceof Error ? error.message : String(error))
    const wrapped: any = new Error('Erreur pendant le téléchargement du dataset ODS en streaming')
    // Preserve the original HTTP status / network code so the final report can sort by it.
    wrapped.code = error?.response?.status ?? error?.code
    throw wrapped
  }
}

/** Attachment entry of a Data-Fair dataset (`attachments` property), file or link. */
export type DFAttachment = {
  type?: string
  name?: string
  title: string
  [k: string]: unknown
}

type OdsAttachment = NonNullable<OdsDataset['attachments']>[number]

/**
 * File name used for an ODS attachment once copied to Data-Fair. The ODS title usually is the
 * original file name ("BP 2023.pdf"); when it has no extension the id is used instead, with the
 * extension derived from the mime type. Path separators are replaced, the name is a file on disk.
 */
export const attachmentFileName = (att: OdsAttachment): string => {
  const title = (att.title ?? '').trim()
  let name = /\.[a-z0-9]{2,5}$/i.test(title) ? title : ''
  if (!name) {
    const ext = att.mimetype?.split('/')[1]?.split(';')[0]?.split('+')[0]
    name = `${att.id ?? 'attachment'}${ext ? '.' + ext : ''}`
  }
  return name.replace(/[/\\]/g, '-')
}

/**
 * Copy the ODS attachments of a dataset to Data-Fair metadata attachments, and list them in the
 * dataset `attachments` property. Files already listed there under the same name are not
 * uploaded again, and entries that do not come from ODS (links, files added by hand) are kept.
 * Returns the number of uploaded files.
 */
export const syncAttachments = async (
  axios: any,
  odsAxios: any,
  dfId: string,
  odsAttachments: OdsAttachment[] | undefined,
  existing: DFAttachment[] | undefined,
  log?: { warning: (msg: string) => any }
): Promise<number> => {
  const current = existing ?? []
  const known = new Set(current.filter(a => a.type === 'file' && a.name).map(a => a.name))
  const added: DFAttachment[] = []
  for (const att of odsAttachments ?? []) {
    if (!att.url) continue
    // a relative url would be sent to Data-Fair with the worker's credentials
    if (!/^https?:\/\//i.test(att.url)) {
      await log?.warning(`Pièce jointe ${att.url} non copiée : URL non supportée`)
      continue
    }
    const name = attachmentFileName(att)
    if (known.has(name)) continue
    // A missing attachment must not fail a dataset whose data was imported: warn and go on.
    try {
      const res = await odsGet(odsAxios, att.url, { responseType: 'arraybuffer' }, { log })
      const uploaded = await dfRetry(async () => {
        const form = new FormData()
        form.append('attachment', Buffer.from(res.data), { filename: name, contentType: att.mimetype || 'application/octet-stream' })
        const length = await promisify(form.getLength.bind(form))()
        return axios.post(`api/v1/datasets/${dfId}/metadata-attachments`, form, {
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
          headers: { ...form.getHeaders(), 'content-length': length.toString() }
        })
      }, log)
      known.add(name)
      added.push({ type: 'file', title: att.title || name, name, mimetype: uploaded.data?.mimetype ?? att.mimetype, size: uploaded.data?.size, updatedAt: uploaded.data?.updatedAt })
    } catch (err: any) {
      await log?.warning(`Pièce jointe ${att.url} non copiée : ${err.message}`)
    }
  }
  if (added.length) await dfRetry(() => axios.patch(`api/v1/datasets/${dfId}`, { attachments: [...current, ...added] }), log)
  return added.length
}
