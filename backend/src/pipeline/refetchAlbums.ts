import path from 'path'
import { lookupReleasesText, type MBReleaseCandidate } from './musicbrainz.js'
import { fetchCoverArt } from './coverart.js'
import { addEmbeddedArt } from '../art.js'
import { driverFor } from '../drivers/index.js'
import { getDb, getTrackByPath, TrackRow } from '../db.js'
import { computeHealth } from './health.js'
import { makeRateLimiter } from './process.js'
import { rescanFile } from '../scanner.js'
import type { Config } from '../config.js'

export type RefetchStep = 'resolve' | 'tags' | 'coverart' | 'health' | 'write'

export type RefetchEvent =
  | { path: string; phase: 'album'; album: string; status: 'running' | 'done' | 'skipped' | 'error'; message?: string }
  | { path: string; step: RefetchStep; status: 'running' | 'ok' | 'warn' | 'error'; message?: string }
  | { path: string; phase: 'done'; album: string; albumartist: string; paths: string[]; healthBefore: number; healthAfter: number; nWritten: number; nSkipped: number; diff: number }

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function normalizeMusicBrainzText(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

export function findExactReleaseCandidate(
  candidates: MBReleaseCandidate[],
  artist: string,
  album: string
): MBReleaseCandidate | undefined {
  const normalizedArtist = normalizeMusicBrainzText(artist)
  const normalizedAlbum = normalizeMusicBrainzText(album)
  return candidates.find(candidate =>
    normalizeMusicBrainzText(candidate.title) === normalizedAlbum &&
    normalizeMusicBrainzText(candidate.artist) === normalizedArtist
  )
}

export function preserveMorePreciseDate(existing: string | undefined, proposed: string): string {
  const precision = (date: string) => /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(date) ? date.length : 0
  return existing && precision(existing) > precision(proposed) ? existing : proposed
}

function firstStr(tags: Record<string, unknown>, key: string): string | null {
  const v = tags[key]
  if (v == null) return null
  return Array.isArray(v) ? (v[0] ?? null) : String(v)
}

interface ReleaseDetails {
  id: string
  title: string
  date: string
  releaseGroupId: string
  albumArtist: string
  labelName: string | null
  labelCatalogNo: string | null
  country: string | null
  totalTracks: number
}

interface AlbumGroup {
  releaseId: string | null
  releaseIds: string[]
  albumartist: string
  album: string
  paths: string[]
  tracks: TrackRow[]
}

export function groupByAlbum(tracks: TrackRow[]): AlbumGroup[] {
  const byName = new Map<string, AlbumGroup>()

  for (const t of tracks) {
    let tags: Record<string, unknown> = {}
    try { tags = JSON.parse(t.tags_json || '{}') } catch { /* keep empty */ }
    const releaseId = firstStr(tags, 'musicbrainz_releaseid') ?? firstStr(tags, 'musicbrainz_albumid') ?? null
    const albumartist = t.albumartist || t.artist || 'Unknown Artist'
    const album = t.album || 'Unknown Album'

    const key = `${albumartist}\u0000${album}`
    let group = byName.get(key)
    if (!group) {
      group = {
        releaseId: releaseId ?? null,
        releaseIds: releaseId ? [releaseId] : [],
        albumartist,
        album,
        paths: [],
        tracks: [],
      }
      byName.set(key, group)
    }
    if (releaseId && !group.releaseIds.includes(releaseId)) {
      group.releaseIds.push(releaseId)
      if (!group.releaseId) group.releaseId = releaseId
    }
    group.paths.push(t.path)
    group.tracks.push(t)
  }

  return [...byName.values()]
}

async function fetchReleaseDetails(
  releaseId: string,
  creds: { username: string; password: string } | undefined,
  acquireMB: () => Promise<void>
): Promise<ReleaseDetails | null> {
  const headers: Record<string, string> = {
    'User-Agent': 'GraffitiTagger/1.0 ( https://github.com/graffiti-tagger )',
    Accept: 'application/json',
  }
  if (creds?.username && creds?.password) {
    headers['Authorization'] = 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
  }
  try {
    await acquireMB()
    const res = await fetch(
      `https://musicbrainz.org/ws/2/release/${releaseId}?inc=artist-credits+release-groups+labels+media&fmt=json`,
      { headers }
    )
    if (!res.ok) return null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rel: any = await res.json()

    const ac: any[] = rel['artist-credit'] ?? []
    const albumArtist = ac.map(x => typeof x === 'string' ? x : (x as { artist?: { name: string } }).artist?.name ?? '').join('')

    const labelInfo: any[] = rel['label-info'] ?? []
    const firstLabel = labelInfo.find((li: any) => li.label?.name)
    const labelName = firstLabel?.label?.name ?? null
    const labelCatalogNo = firstLabel?.['catalog-number'] ?? null

    return {
      id: rel.id,
      title: rel.title ?? '',
      date: rel.date ?? '',
      releaseGroupId: rel['release-group']?.id ?? '',
      albumArtist,
      labelName,
      labelCatalogNo,
      country: rel.country ?? null,
      totalTracks: (rel.media ?? []).reduce((s: number, m: any) => s + (m['track-count'] ?? 0), 0),
    }
  } catch {
    return null
  }
}

interface RefetchResult {
  album: string
  albumartist: string
  releaseId: string | null
  healthBefore: number
  healthAfter: number
  nWritten: number
  nSkipped: number
  diff: number
  skippedPaths: string[]
  error?: string
}

export async function refetchAlbums(
  filePaths: string[],
  config: Config,
  emit: (event: RefetchEvent) => void,
  dryRun = false
): Promise<RefetchResult[]> {
  const db = getDb()
  const ts = config.tagSettings ?? {}
  const creds = config.musicbrainz?.username
    ? { username: config.musicbrainz.username, password: config.musicbrainz.password }
    : undefined

  // Rate limit MusicBrainz: 1 req/s anonymous, 250ms authenticated
  const acquireMB = makeRateLimiter(creds ? 250 : 1100)

  // Load current DB rows for all paths
  const rows: TrackRow[] = []
  for (const p of filePaths) {
    const row = getTrackByPath(db, p)
    if (row) rows.push(row)
  }

  const groups = groupByAlbum(rows)
  const results: RefetchResult[] = []

  for (const group of groups) {
    emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'running' })

    let result: RefetchResult = {
      album: group.album,
      albumartist: group.albumartist,
      releaseId: group.releaseId,
      healthBefore: 100,
      healthAfter: 100,
      nWritten: 0,
      nSkipped: 0,
      diff: 0,
      skippedPaths: [],
    }

    try {
      // ── Step 1: resolve MusicBrainz release ─────────────────────────
      emit({ path: group.paths[0], step: 'resolve', status: 'running' })

      let release: ReleaseDetails | null = null

      // Try every release ID seen in this album group (tracks from different
      // pressings of the same album may carry different MusicBrainz release IDs).
      for (const rid of group.releaseIds) {
        try {
          release = await fetchReleaseDetails(rid, creds, acquireMB)
          if (release) break
        } catch {
          // try the next release ID
        }
      }

      // Fall back to a text search when no stored release ID resolved.
      if (!release && group.releaseIds.length === 0) {
        try {
          const candidates = await lookupReleasesText(group.albumartist, group.album, creds, 10, acquireMB)
          const best = findExactReleaseCandidate(candidates, group.albumartist, group.album)
          if (best) release = await fetchReleaseDetails(best.id, creds, acquireMB)
        } catch (e) {
          emit({ path: group.paths[0], step: 'resolve', status: 'warn', message: (e as Error).message })
        }
      }

      if (!release) {
        emit({ path: group.paths[0], step: 'resolve', status: 'error', message: 'No MusicBrainz release found' })
        result.skippedPaths = group.paths
        result.nSkipped = group.paths.length
        emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'skipped', message: 'No MB release found' })
        results.push(result)
        continue
      }

      emit({ path: group.paths[0], step: 'resolve', status: 'ok', message: release.title })

      // ── Step 2: build proposed tags from release ─────────────────────
      emit({ path: group.paths[0], step: 'tags', status: 'running' })

      const releaseDate = release.date || ''
      const proposedTags: Record<string, string> = {
        album: release.title,
        albumartist: release.albumArtist || group.albumartist,
        date: releaseDate,
      }
      if (release.labelName) proposedTags.label = release.labelName
      if (release.labelCatalogNo) proposedTags.catalognumber = release.labelCatalogNo

      emit({ path: group.paths[0], step: 'tags', status: 'ok' })

      // ── Step 3: cover art ───────────────────────────────────────────
      emit({ path: group.paths[0], step: 'coverart', status: 'running' })

      let coverFetched = false
      const coverEmbeddedPaths = new Set<string>()
      const coverFailedPaths: string[] = []
      try {
        const cover = await fetchCoverArt(
          { releaseId: release.id, releaseGroupId: release.releaseGroupId || null },
          '-1200'
        )
        if (cover) {
          coverFetched = true
          if (!dryRun) {
            for (const p of group.paths) {
              try {
                await addEmbeddedArt(p, cover.data, cover.mimeType, 3, config.bins)
                coverEmbeddedPaths.add(p)
              } catch (e) {
                coverFailedPaths.push(p)
                emit({ path: p, step: 'coverart', status: 'warn', message: 'Cover art embedding failed: ' + (e as Error).message })
              }
            }
          }
        }
      } catch (e) {
        emit({ path: group.paths[0], step: 'coverart', status: 'warn', message: (e as Error).message })
      }
      const coverStatus = coverFetched && (dryRun || coverFailedPaths.length === 0) ? 'ok' : 'warn'
      const coverMessage = !coverFetched
        ? 'No cover art found'
        : dryRun
          ? 'Cover art found (preview)'
          : coverFailedPaths.length > 0
            ? 'Cover art embedded for ' + coverEmbeddedPaths.size + '/' + group.paths.length + ' tracks; ' + coverFailedPaths.length + ' failed'
            : 'Cover art embedded'
      emit({ path: group.paths[0], step: 'coverart', status: coverStatus, message: coverMessage })

      // ── Step 4 & 5: write tags + recompute health ───────────────────
      emit({ path: group.paths[0], step: 'write', status: 'running' })

      let nWritten = 0
      let nSkipped = 0
      const skippedPaths: string[] = []

      for (const t of group.tracks) {
        try {
          let tags: Record<string, unknown> = {}
          try { tags = JSON.parse(t.tags_json || '{}') } catch { /* keep empty */ }

          // Merge proposed album-level tags
          const merged: Record<string, string> = {}
          for (const [k, v] of Object.entries(tags)) {
            merged[k] = Array.isArray(v) ? (v[0] ?? '') : String(v)
          }
          for (const [k, v] of Object.entries(proposedTags)) {
            if (v === '' || v === null || v === undefined) continue
            merged[k] = k === 'date' ? preserveMorePreciseDate(merged[k], v) : v
          }

          // Ensure MusicBrainz IDs are present
          if (release.id) merged.musicbrainz_releaseid = release.id
          if (release.releaseGroupId) merged.musicbrainz_releasegroupid = release.releaseGroupId

          const tagsJson = JSON.stringify(merged)

          // Health before (from existing DB row)
          const hasCoverArtBefore = t.has_cover_art === 1
          const healthBefore = computeHealth(t.tags_json, hasCoverArtBefore, ts)
          result.healthBefore = Math.min(result.healthBefore, healthBefore)

          if (!dryRun) {
            const driver = driverFor(t.path)
            await driver.writeTags(t.path, merged)
            await rescanFile(t.path, driver)

            // Verify the tags were actually persisted. readTags may throw or
            // return an empty map if the write did not take effect.
            const written: Record<string, unknown> = await driver.readTags(t.path).catch(() => ({} as Record<string, unknown>))
            const persisted = Object.entries(merged).every(([k, v]) => {
              const got = written[k]
              if (got == null) return false
              return Array.isArray(got) ? got.includes(v) : String(got) === v
            })
            if (!persisted) {
              throw new Error(`Tags not persisted for ${t.path}`)
            }
          }

          // Health after
          const hasCoverArtAfter = (dryRun && coverFetched) || coverEmbeddedPaths.has(t.path) || t.has_cover_art === 1
          const healthAfter = computeHealth(tagsJson, hasCoverArtAfter, ts)
          result.healthAfter = Math.min(result.healthAfter, healthAfter)

          nWritten++
        } catch (e) {
          nSkipped++
          skippedPaths.push(t.path)
          emit({ path: t.path, step: 'write', status: 'error', message: (e as Error).message })
        }
      }

      result.nWritten = nWritten
      result.nSkipped = nSkipped
      if (nWritten === 0) { result.healthBefore = 0; result.healthAfter = 0 }
      result.skippedPaths = skippedPaths
      result.diff = result.healthAfter - result.healthBefore

      emit({ path: group.paths[0], step: 'write', status: 'ok', message: `${nWritten} written, ${nSkipped} skipped` })
      emit({ path: group.paths[0], phase: 'done', album: group.album, albumartist: group.albumartist, paths: group.paths, healthBefore: result.healthBefore, healthAfter: result.healthAfter, nWritten, nSkipped, diff: result.diff })
      emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'done' })

    } catch (e) {
      emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'error', message: (e as Error).message })
    }

    results.push(result)
  }

  return results
}
