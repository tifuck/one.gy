class _StorageManagerScrub:

    def process_pending_remote_deletes(self):
        """Process queued remote deletions in batches. Called by the background job.
        Deletes files/notes/thumbnails from ALL remote backends, then removes the queue row.
        Failed items are retried with a cooldown and remain visible for operator action
        instead of being silently dropped.

        AUDIT FIX P2-3: the actual backend.delete() network calls run WITHOUT
        holding self._state_lock. Phase A (snapshot the batch + current backend
        set) and Phase C (persist results) run under the lock; the network I/O in
        between does not. Previously the whole loop held the lock across every
        remote delete, so a single slow/offline node could block replication
        finalize, health checks, and admin actions for the entire batch."""
        _now = datetime.now(timezone.utc)
        staged = self._stage_pending_remote_deletes(_now)
        if staged is None:
            return
        work, backends_snapshot = staged
        # ── Phase B (UNLOCKED): perform the remote delete network I/O ──
        errors = 0
        for entry in work:
            errors += self._attempt_pending_remote_delete(entry, backends_snapshot)
        self._persist_pending_remote_deletes(work, errors)

    def _stage_pending_remote_deletes(self, _now):
        """Phase A (locked): claim a batch of tombstones and snapshot the backend set.
        Returns (work, backends) or None when there is nothing to stage."""
        # ── Phase A (locked): snapshot the work items + current backend set ──
        work = []
        backends_snapshot = {}
        with self._state_lock:
            try:
                _all_nodes = [n for n in StorageNode.query.all() if n.node_type != 'local']
                existing_remote_node_ids = {n.id for n in _all_nodes}
                enabled_remote_node_ids = {n.id for n in _all_nodes if n.is_enabled}
                batch_query = PendingRemoteDelete.query.filter(
                    # AUDIT FIX M6: skip parked tombstones (exhausted retries) so
                    # a permanently-failing target cannot churn the LIMIT-100
                    # batch every cycle and starve real deletes. Parked rows stay
                    # for admin visibility; an operator reset re-activates them.
                    PendingRemoteDelete.retry_count < self.DEFERRED_DELETE_MAX_RETRIES,
                    db.or_(
                        PendingRemoteDelete.last_attempt.is_(None),
                        PendingRemoteDelete.last_attempt < _now - self.DEFERRED_DELETE_RETRY_COOLDOWN,
                    )
                )
                _actionable = self._pending_delete_actionable_clause(
                    existing_remote_node_ids, enabled_remote_node_ids)
                if _actionable is not None:
                    batch_query = batch_query.filter(_actionable)
                batch = batch_query.order_by(PendingRemoteDelete.id).limit(100).all()
                if not batch:
                    return None
                self._check_backends_freshness()
                state_backends, _local_backend, state_local_node_id, _version = self._backend_state_snapshot()
                # A local-disk node is never a remote delete target (in relay
                # mode it is disabled and _local_node_id is None, so an id check
                # alone left every tombstone waiting on it forever).
                _remote_nodes = [n for n in StorageNode.query.all() if n.node_type != 'local']
                existing_remote_node_ids = {n.id for n in _remote_nodes}
                enabled_remote_node_ids = {n.id for n in _remote_nodes if n.is_enabled}
                # AUDIT FIX (parked tombstones): a target that is merely OFFLINE
                # is not a failing delete, it is a delete that has not been
                # attempted yet. Snapshot node health so Phase C can tell the two
                # apart and stop burning the retry budget on unreachable nodes.
                unreachable_node_ids = {
                    n.id for n in _remote_nodes if n.is_enabled and n.status in ('offline', 'error')
                }
                backends_snapshot = state_backends
                stage = {
                    'work': work, 'drop_ids': [], 'normalized_targets': 0,
                    'skipped_claims': 0,  # BUG FIX M6: rows claimed by another scheduler owner
                    'waiting_claimed': 0, 'waiting_by_node': {},
                }
                for item in batch:
                    self._stage_pending_remote_delete(
                        stage, item, _now, existing_remote_node_ids, enabled_remote_node_ids, unreachable_node_ids)
                drop_ids = stage['drop_ids']
                normalized_targets = stage['normalized_targets']
                skipped_claims = stage['skipped_claims']
                waiting_claimed = stage['waiting_claimed']
                waiting_by_node = stage['waiting_by_node']
                if skipped_claims:
                    print(f'[STORAGE] Deferred delete: skipped {skipped_claims} tombstone(s) '
                          f'already claimed by another scheduler owner this cycle')
                for nid in sorted(waiting_by_node):
                    print(f'[STORAGE] Deferred delete waiting for disabled node {nid}: '
                          f'{waiting_by_node[nid]} tombstone(s) in this batch stay queued until it is '
                          f're-enabled or removed')
                processed = 0
                for _id in drop_ids:
                    _row = db.session.get(PendingRemoteDelete, _id)
                    if _row is not None:
                        db.session.delete(_row)
                        processed += 1
                if processed or normalized_targets or work or waiting_claimed:
                    db.session.commit()
            except Exception as e:
                print(f'[STORAGE] Failed to stage pending remote deletes: {e}')
                try:
                    db.session.rollback()
                except Exception:
                    pass
                return None
        return work, backends_snapshot

    def _stage_pending_remote_delete(self, stage, item, _now, existing_remote_node_ids, enabled_remote_node_ids,
                                     unreachable_node_ids):
        """Validate, normalize and claim one tombstone; queue it for Phase B unless it only waits on disabled nodes."""
        # AUDIT FIX C2/M1: refuse to dispatch any queued delete whose
        # category/file_id fails strict validation; drop it so it can
        # never stall the queue forever.
        try:
            _validate_storage_args(item.category, item.file_id)
        except ValueError as _ve:
            print(f'[STORAGE] Dropping unsafe pending delete {item.id} '
                  f'({item.category}/{item.file_id!r}): {_ve}')
            stage['drop_ids'].append(item.id)
            return
        target_node_ids = self._decode_pending_remote_delete_node_ids(item.target_node_ids)
        if not target_node_ids:
            # Legacy/malformed rows may predate persisted targets. Every
            # extant remote node remains a possible owner, including a
            # disabled node that cannot be contacted yet.
            target_node_ids = set(existing_remote_node_ids)
        else:
            # A target whose StorageNode row is gone (or the local disk) can
            # never be deleted from. Drop it from the persisted set so the SQL
            # actionable filter can prove a row waits only on disabled nodes
            # instead of re-claiming it every cycle.
            target_node_ids &= existing_remote_node_ids
        if not target_node_ids:
            stage['drop_ids'].append(item.id)
            return
        normalized_json = json.dumps(sorted(target_node_ids))
        if item.target_node_ids != normalized_json:
            item.target_node_ids = normalized_json
            stage['normalized_targets'] += 1
        try:
            deleted_node_ids = self._normalize_pending_remote_delete_node_ids(json.loads(item.deleted_node_ids or '[]'))
        except Exception:
            deleted_node_ids = set()
        # Partition still-needed targets into vanished nodes (the
        # StorageNode row is gone), disabled nodes that must stay
        # queued, and enabled nodes we can contact now.
        vanished = set()
        waiting_disabled = set()
        attempt_nodes = []
        for nid in sorted(target_node_ids):
            if nid in deleted_node_ids:
                continue
            if nid not in existing_remote_node_ids:
                vanished.add(nid)
                continue
            if nid not in enabled_remote_node_ids:
                waiting_disabled.add(nid)
                continue
            attempt_nodes.append(nid)
        for nid in waiting_disabled:
            stage['waiting_by_node'][nid] = stage['waiting_by_node'].get(nid, 0) + 1
        # Waiting ONLY on disabled nodes: nothing to do this cycle.
        # The SQL filter above already skips rows it can prove are
        # waiting-only; anything it could not prove is claimed below
        # (cooldown) but kept out of the Phase-B work list.
        waiting_only = bool(waiting_disabled) and not attempt_nodes and not vanished
        # BUG FIX M6 (scheduler split-brain): claim the tombstone row
        # atomically BEFORE any Phase-B work, re-using the exact
        # eligibility predicate the batch SELECT above used. InnoDB
        # re-evaluates the WHERE on a current read under the row
        # lock, so if another scheduler owner claimed the row after
        # our snapshot, rowcount is 0 and we skip it — only ONE
        # owner ever runs backend.delete() and the Phase-C
        # retry_count/deleted_node_ids bookkeeping for a tombstone
        # (no more last-writer-wins progress regression). The claim
        # writes last_attempt=now, so a row whose owner dies
        # mid-flight is naturally invisible to the next batch until
        # the normal retry cooldown expires.
        _claim = db.session.execute(
            update(PendingRemoteDelete)
            .where(
                PendingRemoteDelete.id == item.id,
                PendingRemoteDelete.retry_count < self.DEFERRED_DELETE_MAX_RETRIES,
                db.or_(
                    PendingRemoteDelete.last_attempt.is_(None),
                    PendingRemoteDelete.last_attempt < _now - self.DEFERRED_DELETE_RETRY_COOLDOWN,
                ),
            )
            .values(last_attempt=_now)
            # The default 'auto' session sync re-evaluates this WHERE
            # in Python against loaded rows (naive DB datetimes vs the
            # aware _now) and raises, failing every retried tombstone.
            .execution_options(synchronize_session=False)
        )
        if _claim.rowcount != 1:
            stage['skipped_claims'] += 1
            return
        if waiting_only:
            stage['waiting_claimed'] += 1
            return
        stage['work'].append({
            'id': item.id,
            'category': item.category,
            'file_id': item.file_id,
            'generation': item.generation,
            'target': set(target_node_ids),
            'deleted': set(deleted_node_ids),
            'vanished': vanished,
            'waiting_disabled': waiting_disabled,
            'attempt_nodes': attempt_nodes,
            'unreachable_nodes': set(unreachable_node_ids),
        })

    def _attempt_pending_remote_delete(self, entry, backends_snapshot):
        """Phase B (UNLOCKED): delete one tombstone's object on its target nodes. Returns the backend error count."""
        errors = 0
        newly_deleted = set(entry['vanished'])
        attempt_error_count = 0
        # AUDIT FIX (parked tombstones): count an UNREACHABLE target
        # separately from a genuine delete failure. retry_count used to be
        # incremented on every cycle whenever attempt_nodes was non-empty --
        # including when the only obstacle was a node that was simply offline
        # -- so an outage lasting DEFERRED_DELETE_MAX_RETRIES (50) cycles
        # permanently parked the tombstone and the deleted objects stayed on
        # that node forever.
        attempt_unreachable_count = 0
        attempt_deferred_count = 0
        disk_id = self._inflight_remote_disk_id(entry['category'], entry['file_id'])
        _unreachable = entry.get('unreachable_nodes', set())
        # AUDIT FIX H4: a tombstone outlives the row it deleted. If a live
        # row now exists under the same key but with a DIFFERENT generation
        # marker (re-created object, DB restore, regenerated thumbnail), the
        # tombstone is stale: blindly deleting would destroy the new
        # generation's remote copies (which then re-replicate as 'synced',
        # leaving the scrub's 7-day reverify floor to self-heal very slowly).
        # Drop the stale tombstone instead of deleting. NULL generation =
        # legacy tombstone: keep the old delete-anyway behavior.
        if entry.get('generation'):
            _stale = False
            try:
                with db.session.no_autoflush:
                    _live = self._current_delete_generation(entry['category'], entry['file_id'])
                if _live is not None and _live != entry['generation']:
                    _stale = True
            except Exception as _gen_err:
                # AUDIT FIX (finding 9): a generation-lookup ERROR used to
                # fail open ('proceeding with delete') — an unknown DB
                # state authorised deleting remote bytes, which could
                # destroy a re-created object's only copies. Fail closed:
                # defer this cycle without burning retry budget; the next
                # cycle re-checks with a healthy DB.
                print(f'[STORAGE] Generation check failed for {entry["category"]}/{entry["file_id"]}; '
                      f'DEFERRING remote delete this cycle (fail-closed): {_gen_err}')
                entry['generation_check_failed'] = True
                entry['newly_deleted'] = set()
                entry['attempt_error_count'] = 0
                entry['attempt_unreachable_count'] = 0
                return errors
            if _stale:
                print(f'[STORAGE] AUDIT FIX H4: skipping deferred delete for '
                      f"{entry['category']}/{entry['file_id']}: live row generation differs from the "
                      f'tombstone (object re-created after delete); dropping stale tombstone')
                entry['stale_tombstone'] = True
                entry['newly_deleted'] = set()
                entry['attempt_error_count'] = 0
                entry['attempt_unreachable_count'] = 0
                return errors
        for nid in entry['attempt_nodes']:
            backend = backends_snapshot.get(nid)
            if not backend:
                errors += 1
                attempt_unreachable_count += 1
                continue
            acquired = False
            try:
                acquired = self._try_acquire_inflight_write(entry['category'], disk_id, nid)
                if not acquired:
                    attempt_deferred_count += 1
                    continue
                backend.delete(entry['category'], entry['file_id'])
                newly_deleted.add(nid)
            except Exception as e:
                entry['failure'] = f"{entry['category']}/{entry['file_id']} on node {nid}: {e}"
                errors += 1
                if nid in _unreachable:
                    attempt_unreachable_count += 1
                else:
                    attempt_error_count += 1
            finally:
                if acquired:
                    self._release_inflight_write(entry['category'], disk_id, nid)
        entry['newly_deleted'] = newly_deleted
        entry['attempt_error_count'] = attempt_error_count
        entry['attempt_unreachable_count'] = attempt_unreachable_count
        entry['attempt_deferred_count'] = attempt_deferred_count
        return errors

    def _persist_pending_remote_deletes(self, work, errors):
        """Phase C (locked): record per-tombstone results, drop finished rows, park exhausted ones."""
        # ── Phase C (locked): persist results ──
        with self._state_lock:
            processed = 0
            queued = 0
            warned = 0
            parked = 0
            failures = [entry['failure'] for entry in work if entry.get('failure')]
            try:
                _now2 = datetime.now(timezone.utc)
                for entry in work:
                    item = db.session.get(PendingRemoteDelete, entry['id'])
                    if item is None:
                        continue  # removed concurrently — nothing to persist
                    if entry.get('stale_tombstone'):
                        # AUDIT FIX H4: the target object was re-created under
                        # the same storage key after this tombstone was queued;
                        # drop the stale tombstone without touching the new
                        # generation's remote copies.
                        db.session.delete(item)
                        processed += 1
                        continue
                    deleted_node_ids = entry['deleted'] | entry.get('newly_deleted', set())
                    item.deleted_node_ids = json.dumps(sorted(deleted_node_ids))
                    if entry['target'].issubset(deleted_node_ids):
                        db.session.delete(item)
                        processed += 1
                        continue
                    item.last_attempt = _now2
                    queued += 1
                    if entry.get('generation_check_failed'):
                        # AUDIT FIX (finding 9): the cycle was deferred because
                        # the generation lookup errored, not because a delete
                        # failed — keep it queued without burning retry budget.
                        continue
                    # Nothing failed and what is left waits on disabled nodes:
                    # not a failed attempt, so no retry budget is burned.
                    waiting_only = bool(entry.get('waiting_disabled')) and entry.get('attempt_error_count', 0) == 0
                    if waiting_only:
                        continue
                    # AUDIT FIX (parked tombstones): an outage is not a failed
                    # delete attempt. If nothing succeeded but every obstacle was
                    # an unreachable/offline node, keep the tombstone queued
                    # WITHOUT burning retry budget -- otherwise a node that was
                    # never disabled but merely offline for ~4 hours (50 cycles x
                    # the 5-minute cooldown) parked its tombstones permanently and
                    # the deleted objects were never reclaimed.
                    if (entry.get('attempt_error_count', 0) == 0
                            and (entry.get('attempt_unreachable_count', 0) > 0
                                 or entry.get('attempt_deferred_count', 0) > 0)):
                        continue
                    item.retry_count = (item.retry_count or 0) + 1
                    if item.retry_count >= self.DEFERRED_DELETE_MAX_RETRIES:
                        # AUDIT FIX M6: terminal park — stop re-attempting this
                        # tombstone (it is excluded from future batches); the
                        # health check retries parked rows every
                        # EXHAUSTED_REPLICA_REVIVE_INTERVAL while the node is healthy.
                        parked += 1
                    elif item.retry_count == self.DEFERRED_DELETE_WARN_RETRIES:
                        warned += 1
                db.session.commit()
                if processed > 0 or failures or warned > 0 or parked > 0:
                    print(
                        f'[STORAGE] Processed {processed} deferred remote deletes '
                        f'({errors} backend errors, {queued} still queued, {warned} at '
                        f'{self.DEFERRED_DELETE_WARN_RETRIES} failed attempts)'
                        + (f'; first failure: {failures[0]}' if failures else '')
                    )
                if parked:
                    print(f'[STORAGE] [WARNING] Deferred delete PARKED {parked} tombstone(s) after '
                          f'{self.DEFERRED_DELETE_MAX_RETRIES} failed attempts; retried automatically every '
                          f'{self.EXHAUSTED_REPLICA_REVIVE_INTERVAL} while the node passes health checks')
            except Exception as e:
                print(f'[STORAGE] Failed to persist pending remote deletes: {e}')
                try:
                    db.session.rollback()
                except Exception:
                    pass

    def _pending_delete_actionable_clause(self, existing_remote_node_ids, enabled_remote_node_ids):
        """SQL filter that drops tombstones PROVABLY waiting only on disabled
        nodes, so they cannot fill the LIMIT-100 batch and starve deletes on
        enabled nodes. Target/deleted sets are JSON int arrays; they are
        normalised to ',a,b,' so set membership is a portable LIKE. A row is
        excluded only when every target is a known remote node, no enabled
        target is still outstanding and some disabled target is; anything
        unrecognised (legacy NULL/empty targets, vanished ids, odd formatting)
        stays selected and is re-checked in Python. None = no disabled nodes."""
        disabled = set(existing_remote_node_ids) - set(enabled_remote_node_ids)
        if not disabled:
            return None

        def _ids(col):
            return db.func.replace(db.func.replace(db.func.replace(
                db.func.coalesce(col, ''), ' ', ''), '[', ','), ']', ',')

        targets = _ids(PendingRemoteDelete.target_node_ids)
        deleted = _ids(PendingRemoteDelete.deleted_node_ids)
        unknown_left = targets
        for nid in sorted(existing_remote_node_ids):
            unknown_left = db.func.replace(unknown_left, f',{int(nid)},', ',')

        def _outstanding(nid):
            return db.and_(targets.like(f'%,{int(nid)},%'), db.not_(deleted.like(f'%,{int(nid)},%')))

        return db.or_(
            unknown_left != ',',
            *[_outstanding(nid) for nid in sorted(enabled_remote_node_ids)],
            db.not_(db.or_(*[_outstanding(nid) for nid in sorted(disabled)])),
        )

    # Prefix of every last_error the scrub writes, so triage can tell its
    # verdict on a local copy from an ordinary transfer failure.
    SCRUB_VERDICT_MARK = 'SCRUB: '

    def reset_failed_replication_state(self, exhausted_only=False, include_deferred_deletes=True):
        """Reset failed replica state so replication can resume after an operator fix."""
        with self._state_lock:
            counts = {
                'files': 0,
                'notes': 0,
                'thumbnails': 0,
                'deferred_deletes': 0,
            }

            def _reset_query(query, category_name):
                rows = query.all()
                for row in rows:
                    row.status = 'pending'
                    row.error_count = 0
                    row.last_error = None
                    row.verified_at = None
                counts[category_name] = len(rows)

            # Rows of local-only files are not failures to retry.
            self._drop_local_only_replicas(_remote_backup_max_bytes(fresh=True))
            # 'missing' is parked too (no source when last checked): retry it.
            file_query = FileReplica.query.filter(FileReplica.status.in_(('error', 'missing')))
            note_query = NoteReplica.query.filter(NoteReplica.status.in_(('error', 'missing')))
            thumb_query = ThumbnailReplica.query.filter(ThumbnailReplica.status.in_(('error', 'missing')))
            if exhausted_only:
                file_query = file_query.filter(db.or_(
                    FileReplica.status == 'missing', FileReplica.error_count >= self.MAX_ERROR_RETRIES))
                note_query = note_query.filter(db.or_(
                    NoteReplica.status == 'missing', NoteReplica.error_count >= self.MAX_ERROR_RETRIES))
                thumb_query = thumb_query.filter(db.or_(
                    ThumbnailReplica.status == 'missing', ThumbnailReplica.error_count >= self.MAX_ERROR_RETRIES))

            _reset_query(file_query, 'files')
            _reset_query(note_query, 'notes')
            _reset_query(thumb_query, 'thumbnails')

            if include_deferred_deletes:
                delete_query = PendingRemoteDelete.query
                if exhausted_only:
                    delete_query = delete_query.filter(PendingRemoteDelete.retry_count >= self.DEFERRED_DELETE_WARN_RETRIES)
                delete_rows = delete_query.all()
                for row in delete_rows:
                    row.retry_count = 0
                    row.last_attempt = None
                counts['deferred_deletes'] = len(delete_rows)

            db.session.commit()
            return counts

    def run_integrity_scrub(self, max_items=100, max_checksum_items=10, max_deep_verify_items=2, max_seconds=0, min_reverify_age_seconds=0):
        # AUDIT FIX (scrub lock release): previously this wrapped the ENTIRE
        # scrub in `with self._state_lock`, holding the lock across every remote
        # network probe (SSH connect up to 120s, remote sha256sum up to 300s per
        # file, S3 head_object). On a slow/unreachable backup node a single pass
        # could freeze the replication cycle, deferred deletes, health checks and
        # admin add/remove-node for minutes. The scrub now mirrors the 3-phase
        # lock-release pattern used by run_replication_cycle / health_check_all:
        #   Phase A (locked)   -- snapshot the replica batch + expected values
        #   Phase B (UNLOCKED) -- run all remote/local probes (the slow part)
        #   Phase C (locked)   -- apply verdicts with concurrency-safe conditional
        #                         UPDATEs (skip rows a concurrent writer moved out
        #                         of 'synced'), self-heal notes, then commit.
        self._encrypt_legacy_plaintext_thumbnails()
        return self._run_integrity_scrub_locked(
            max_items=max_items, max_checksum_items=max_checksum_items,
            max_deep_verify_items=max_deep_verify_items, max_seconds=max_seconds,
            min_reverify_age_seconds=min_reverify_age_seconds)

    # Legacy plaintext thumbnails re-encrypted per scrub pass. Each one requeues
    # its remote replicas, so this also bounds the re-upload burst.
    LEGACY_THUMBNAIL_ENCRYPT_BATCH = 50

    def _encrypt_legacy_plaintext_thumbnails(self, limit=None):
        """Re-encrypt up to `limit` local non-E2EE thumbnails still stored as
        plain JPEG (written before thumbnails were encrypted at rest).
        save_thumbnail() requeues every remote replica, so the replication loop
        overwrites the plaintext copies on remote nodes. Idempotent: thumbnails
        that are already tokens are skipped."""
        limit = self.LEGACY_THUMBNAIL_ENCRYPT_BATCH if limit is None else limit
        _backends, local_backend, _local_node_id, _version = self._backend_state_snapshot()
        if local_backend is None:
            return 0
        try:
            names = sorted(n for n in (local_backend.list_files('thumbnails') or [])
                           if n.endswith('.jpg') and not _is_internal_storage_artifact(n))
        except Exception as e:
            print(f'[SCRUB] Could not list local thumbnails for re-encryption: {e}')
            return 0
        encrypted = 0
        for name in names:
            if encrypted >= limit:
                break
            file_id = name[:-len('.jpg')]
            try:
                with open(local_backend.get_path('thumbnails', name), 'rb') as f:
                    if f.read(len(_THUMBNAIL_FERNET_PREFIX)) == _THUMBNAIL_FERNET_PREFIX:
                        continue
                file_obj = db.session.get(File, file_id)
                if file_obj is None or file_obj.is_e2e_encrypted or not file_obj.has_thumbnail:
                    continue
                data = local_backend.get_data('thumbnails', name)
                data_sum = hashlib.sha256(data).hexdigest()
                if file_obj.thumbnail_checksum and file_obj.thumbnail_checksum != data_sum:
                    # Not the authoritative bytes: the scrub/replication repair
                    # restores them first, a later pass encrypts the result.
                    continue
                if self.save_thumbnail(file_id, data, replace_checksum=data_sum):
                    db.session.commit()
                    encrypted += 1
            except Exception as e:
                try:
                    db.session.rollback()
                except Exception:
                    pass
                print(f'[SCRUB] Could not re-encrypt legacy thumbnail {name}: {e}')
        if encrypted:
            print(f'[SCRUB] Re-encrypted {encrypted} legacy plaintext thumbnail(s); remote copies requeued')
        return encrypted

    def _scrub_persist(self, model, replica, values, snapshot=None):
        """Apply a scrub verdict to a replica with a concurrency-safe conditional
        UPDATE: the write only lands while the row is still 'synced'. During the
        unlocked probe phase a concurrent HTTP-path re-upload may have reset the
        remote replica to 'pending' (or a delete may have removed it); in that
        case we must NOT clobber the fresher state with a stale verdict. Returns
        True if the row was updated. `values` maps model attribute NAMES to new
        values. `snapshot` maps attribute names to the values read in Phase A
        (checksum, verified_at); they must still match too, so a row that was
        re-synced during the probe window (pending -> synced again, ABA) is not
        given a verdict about bytes that have since been replaced."""
        rid = getattr(replica, 'id', None)
        if rid is None:
            return False
        try:
            update_cols = {getattr(model, k): v for k, v in values.items()}
            conditions = [model.id == rid, model.status == 'synced']
            for key, expected in (snapshot or {}).items():
                col = getattr(model, key)
                if expected is None:
                    conditions.append(col.is_(None))
                    continue
                if isinstance(expected, datetime) and expected.tzinfo is not None:
                    expected = expected.astimezone(timezone.utc).replace(tzinfo=None)
                conditions.append(col == expected)
            rows = db.session.query(model).filter(*conditions).update(update_cols, synchronize_session=False)
            db.session.commit()
            return bool(rows)
        except Exception as e:
            print(f'[SCRUB] Failed to persist verdict for {model.__name__} {rid}: {e}')
            try:
                db.session.rollback()
            except Exception:
                pass
            return False

    def _run_integrity_scrub_locked(self, max_items=100, max_checksum_items=10, max_deep_verify_items=2, max_seconds=0, min_reverify_age_seconds=0):
        """3-phase integrity scrub (method name retained for the regression
        suite). Audits synced REMOTE and LOCAL replicas for existence/size/
        checksum drift. Phase A snapshots the batch under self._state_lock,
        Phase B performs the slow probes WITHOUT the lock, and Phase C applies
        verdicts under the lock using concurrency-safe conditional UPDATEs.

        Physical note failures go to missing-replica recovery. Metadata drift
        uses note reconciliation; other mismatches go to error triage.

        The local-replica audit detects local disk corruption (bit rot, partial
        writes) by comparing the local copy against remote sibling sizes and the
        canonical checksum. Without it, corrupted local data would become the
        "source of truth" and silently propagate to every remote node."""
        stats = dict.fromkeys(('audited', 'corrupted', 'metadata_fixed', 'checksum_verified',
                               'local_audited', 'note_self_healed', 'deep_verified'), 0)
        checksum_enabled = self._is_checksum_enabled()

        # S3 COST FIX: optional re-verification floor. When >0, replicas whose
        # verified_at is newer than this many seconds are skipped this pass, so a
        # healthy object is not re-probed (a billable S3 head_object each) every
        # 15 min forever. A replica that has never been verified (verified_at IS
        # NULL) is always eligible, so freshly-synced data is still checked
        # promptly. 0 = no floor (every synced replica is eligible — the original
        # behavior, which the unit tests exercise via direct calls).
        _reverify_cutoff = None
        if min_reverify_age_seconds and int(min_reverify_age_seconds) > 0:
            _reverify_cutoff = datetime.now(timezone.utc) - timedelta(seconds=int(min_reverify_age_seconds))

        work = self._scrub_snapshot_work(max_items, max_checksum_items, checksum_enabled, _reverify_cutoff)
        stats['deep_verified'] = self._scrub_probe_work(work, max_seconds, max_deep_verify_items)
        _now = datetime.now(timezone.utc)
        heal_queue = self._scrub_apply_verdicts(work, _now, stats)
        self._scrub_heal_notes(heal_queue, _now, stats)

        audited = stats['audited']
        corrupted = stats['corrupted']
        metadata_fixed = stats['metadata_fixed']
        checksum_verified = stats['checksum_verified']
        local_audited = stats['local_audited']
        note_self_healed = stats['note_self_healed']
        deep_verified = stats['deep_verified']
        if audited or corrupted or metadata_fixed or checksum_verified or note_self_healed or deep_verified:
            local_note = f', {local_audited} local' if local_audited > 0 else ''
            deep_note = f', deep-verified {deep_verified}' if deep_verified > 0 else ''
            print(
                f'[SCRUB] Audited {audited} replicas ({audited - local_audited} remote{local_note}), '
                f'fixed {metadata_fixed} metadata rows, '
                f'checksum-verified {checksum_verified}{deep_note}, found {corrupted} mismatches'
            )
        if note_self_healed > 0:
            print(f'[SCRUB] Self-healed {note_self_healed} note(s) from local authoritative data')
        return corrupted

    def _scrub_snapshot_work(self, max_items, max_checksum_items, checksum_enabled, _reverify_cutoff):
        """Phase A (locked) of the integrity scrub. Returns the work items (empty on failure)."""
        def _reverify_clause(model):
            if _reverify_cutoff is None:
                return db.true()
            return db.or_(model.verified_at.is_(None), model.verified_at < _reverify_cutoff)

        # ─────────────────────────── Phase A (locked) ───────────────────────────
        # Snapshot the replica batch and compute the currently-authoritative
        # expected size/checksum/version for each, plus a per-category checksum
        # budget assignment. No network I/O here.
        work = []
        self._state_lock.acquire()
        try:
            try:
                self._check_backends_freshness()
            except Exception:
                pass
            backends, _local_backend, local_node_id, _version = self._backend_state_snapshot()

            _file_size_cache = {}
            _file_checksum_cache = {}
            _thumb_auth_cache = {}

            def _expected_file_size(file_id, exclude_node_id):
                key = (file_id, exclude_node_id)
                if key not in _file_size_cache:
                    _file_size_cache[key] = self._tracked_file_size_bytes(
                        file_id, exclude_node_id=exclude_node_id, allow_local=False)
                return _file_size_cache[key]

            def _expected_file_checksum(file_id, exclude_node_id):
                key = (file_id, exclude_node_id)
                if key not in _file_checksum_cache:
                    # AUDIT FIX (S1): no authority -> None (skip the verdict), never a
                    # hash of the local copy, which may be the corrupt one.
                    _file_checksum_cache[key] = self._tracked_file_checksum_hex(
                        file_id, exclude_node_id=exclude_node_id, allow_local=False)
                return _file_checksum_cache[key]

            def _thumb_authority_checksum(file_id, thumb_type, exclude_node_id):
                # File.thumbnail[_e2e]_checksum, else a verified sibling's
                # recorded checksum -- never a hash of the local disk copy,
                # which may itself be the corrupt one.
                key = (file_id, thumb_type, exclude_node_id)
                if key not in _thumb_auth_cache:
                    _tf = db.session.get(File, file_id)
                    _sum = None
                    if _tf is not None:
                        _sum = _tf.thumbnail_e2e_checksum if thumb_type == 'e2e' else _tf.thumbnail_checksum
                    if not _sum:
                        _sib = ThumbnailReplica.query.filter(
                            ThumbnailReplica.file_id == file_id,
                            ThumbnailReplica.thumb_type == thumb_type,
                            ThumbnailReplica.status == 'synced',
                            ThumbnailReplica.checksum.isnot(None),
                            ThumbnailReplica.checksum_verified.isnot(False),
                            ThumbnailReplica.node_id != exclude_node_id,
                        ).order_by(ThumbnailReplica.verified_at.desc(), ThumbnailReplica.id.desc()).first()
                        _sum = _sib.checksum if _sib else None
                    _thumb_auth_cache[key] = _sum
                return _thumb_auth_cache[key]

            # AUDIT FIX P1-6: split the checksum budget per category so one
            # category cannot starve the others (mutable lists so closures can
            # decrement the local budgets).
            _total_checksum_budget = max(0, int(max_checksum_items or 0))
            # The budget only limits checksums that cost something extra: a hash
            # exec on an SSH node. A local hash is disk I/O alone (the pass stays
            # bounded by integrity_scrub_max_seconds) and S3 returns the SHA-256
            # in the head_object the audit sends anyway, so those are taken for
            # every audited row. Budgeting them meant ~8 local hashes per pass
            # while every other row got a size-only audit that still stamped
            # verified_at, so a full hash pass over a large library took about a
            # year. A budget of 0 still disables all checksum verification.
            # shortcut: local hashing has no byte budget; add one if a sweep of
            # the whole payload volume ever saturates the disk.
            _base_budget, _remainder = divmod(_total_checksum_budget, 3)
            file_csum_budget, note_csum_budget, thumb_csum_budget = [
                _base_budget + (1 if index < _remainder else 0)
                for index in range(3)
            ]
            _local_budget = max(0, int(max_items or 0)) if _total_checksum_budget else 0
            local_file_csum_budget = [_local_budget]
            local_note_csum_budget = [_local_budget]
            local_thumb_csum_budget = [_local_budget]

            self._scrub_remote_work(
                work, backends, local_node_id, max_items, checksum_enabled, _reverify_clause,
                _expected_file_size, _expected_file_checksum, _thumb_authority_checksum,
                file_csum_budget, note_csum_budget, thumb_csum_budget)

            # ---- local replicas (detect local bit-rot) ----
            if local_node_id:
                self._scrub_local_work(
                    work, local_node_id, max_items, checksum_enabled, _reverify_clause, _expected_file_checksum,
                    local_file_csum_budget, local_note_csum_budget, local_thumb_csum_budget)
        except Exception as e:
            print(f'[SCRUB] Integrity scrub setup failed: {e}')
            try:
                db.session.rollback()
            except Exception:
                pass
            work = []
        finally:
            try:
                self._state_lock.release()
            except RuntimeError:
                pass
        return work

    def _scrub_remote_work(self, work, backends, local_node_id, max_items, checksum_enabled, _reverify_clause,
                           _expected_file_size, _expected_file_checksum, _thumb_authority_checksum,
                           file_csum_budget, note_csum_budget, thumb_csum_budget):
        """Phase A work items for synced remote file, note and thumbnail replicas."""
        # S3 checksums ride on the audit's own head_object, so they do not spend
        # the budget (a budget of 0 still disables them).
        _csum_on = (file_csum_budget + note_csum_budget + thumb_csum_budget) > 0

        def _csum_free(backend):
            return _csum_on and isinstance(backend, _S3Backend)

        # Disabled nodes may have the oldest replicas. Exclude them before LIMIT.
        remote_ids = [nid for nid, backend in backends.items() if nid != local_node_id and backend]
        if not remote_ids:
            return

        # ---- remote files ----
        for r in FileReplica.query.filter(
            FileReplica.status == 'synced',
            FileReplica.node_id.in_(remote_ids),
            _reverify_clause(FileReplica),
        ).order_by(*_order_by_nulls_first_asc(FileReplica.verified_at), db.func.rand()).limit(max_items).all():
            backend = backends[r.node_id]
            exp_sum = _expected_file_checksum(r.file_id, r.node_id) if checksum_enabled else None
            want_csum = bool(checksum_enabled and exp_sum and (file_csum_budget > 0 or _csum_free(backend))
                             and hasattr(backend, 'checksum'))
            if want_csum and not _csum_free(backend):
                file_csum_budget -= 1
            work.append({
                'kind': 'remote_file', 'replica': r, 'node_id': r.node_id,
                'backend': backend, 'cat': 'files',
                'disk_id': f'{r.file_id}.enc', 'resource_id': r.file_id,
                'cur_size': r.size_bytes, 'cur_checksum': r.checksum, 'cur_verified_at': r.verified_at,
                'exp_size': _expected_file_size(r.file_id, r.node_id),
                'exp_checksum': exp_sum, 'want_csum': want_csum,
                'deep_verify_eligible': bool(want_csum and hasattr(backend, 'get')),
            })

        # ---- remote notes ----
        for r in NoteReplica.query.filter(
            NoteReplica.status == 'synced',
            NoteReplica.node_id.in_(remote_ids),
            _reverify_clause(NoteReplica),
        ).order_by(*_order_by_nulls_first_asc(NoteReplica.verified_at), db.func.rand()).limit(max_items).all():
            backend = backends[r.node_id]
            note_obj = db.session.get(Note, r.note_id)
            if not note_obj:
                continue
            note_version = int(note_obj.content_version or 1)
            exp_sum = note_obj.content_checksum or self._tracked_note_checksum_hex(
                r.note_id, exclude_node_id=r.node_id, allow_local=False)
            # DB-only prechecks (version / recorded checksum) -- no network.
            precheck_bad = (
                (r.synced_version or 0) != note_version
                or (r.target_version or 0) not in (0, note_version)
                or bool(exp_sum and r.checksum != exp_sum)
            )
            want_csum = bool(checksum_enabled and not precheck_bad and exp_sum
                             and (note_csum_budget > 0 or _csum_free(backend)) and hasattr(backend, 'checksum'))
            if want_csum and not _csum_free(backend):
                note_csum_budget -= 1
            work.append({
                'kind': 'remote_note', 'replica': r, 'node_id': r.node_id,
                'backend': backend, 'cat': 'notes',
                'disk_id': r.note_id, 'resource_id': r.note_id,
                'note_version': note_version, 'note_size': note_obj.size,
                'synced_version': r.synced_version, 'target_version': r.target_version,
                'cur_checksum': r.checksum, 'cur_verified_at': r.verified_at, 'exp_checksum': exp_sum,
                'precheck_bad': precheck_bad, 'want_csum': want_csum,
                'deep_verify_eligible': bool(want_csum and hasattr(backend, 'get')),
            })

        # ---- remote thumbnails ----
        for r in ThumbnailReplica.query.filter(
            ThumbnailReplica.status == 'synced',
            ThumbnailReplica.node_id.in_(remote_ids),
            _reverify_clause(ThumbnailReplica),
        ).order_by(*_order_by_nulls_first_asc(ThumbnailReplica.verified_at), db.func.rand()).limit(max_items).all():
            backend = backends[r.node_id]
            ttype = 'e2e' if r.thumb_type == 'e2e' else 'jpg'
            # A remote thumbnail is judged against the AUTHORITATIVE checksum,
            # not against the local copy's size: a truncated local thumbnail
            # used to mark every healthy remote copy 'error'. The local size
            # is only used (Phase B) when no remote checksum is available AND
            # the local copy itself hashes to the authoritative value.
            auth_sum = _thumb_authority_checksum(r.file_id, r.thumb_type, r.node_id)
            exp_sum = auth_sum if checksum_enabled else None
            want_csum = bool(checksum_enabled and exp_sum and (thumb_csum_budget > 0 or _csum_free(backend))
                             and hasattr(backend, 'checksum'))
            if want_csum and not _csum_free(backend):
                thumb_csum_budget -= 1
            work.append({
                'kind': 'remote_thumb', 'replica': r, 'node_id': r.node_id,
                'backend': backend, 'cat': 'thumbnails',
                'disk_id': f'{r.file_id}.{ttype}', 'resource_id': r.file_id,
                'thumb_type': r.thumb_type,
                'cur_size': r.size_bytes, 'cur_checksum': r.checksum, 'cur_verified_at': r.verified_at,
                'exp_size': None, 'auth_checksum': auth_sum,
                'exp_checksum': exp_sum, 'want_csum': want_csum,
                'deep_verify_eligible': bool(want_csum and hasattr(backend, 'get')),
            })

    def _scrub_local_work(self, work, local_node_id, max_items, checksum_enabled, _reverify_clause, _expected_file_checksum,
                          local_file_csum_budget, local_note_csum_budget, local_thumb_csum_budget):
        """Phase A work items for synced local replicas (detects local bit-rot)."""
        for r in FileReplica.query.filter_by(
            node_id=local_node_id, status='synced',
        ).filter(_reverify_clause(FileReplica)).order_by(*_order_by_nulls_first_asc(FileReplica.verified_at), db.func.rand()).limit(max_items).all():
            exp_sum = _expected_file_checksum(r.file_id, local_node_id) if checksum_enabled else None
            want_csum = bool(checksum_enabled and exp_sum and local_file_csum_budget[0] > 0)
            if want_csum:
                local_file_csum_budget[0] -= 1
            sib = FileReplica.query.filter(
                FileReplica.file_id == r.file_id,
                FileReplica.status == 'synced',
                FileReplica.node_id != local_node_id,
                FileReplica.size_bytes.isnot(None),
            ).order_by(FileReplica.verified_at.desc()).first()
            # AUDIT FIX (M1 local size coverage): capture the DB-authoritative
            # File.disk_size as a fallback expected size. With no remote
            # sibling (single-node deployment) the size check previously had
            # no reference and silently skipped, so a truncated local copy
            # went undetected by the scrub unless a stored checksum existed.
            # File.disk_size is authoritative (never derived from the local
            # bytes — see _update_file_disk_metadata_from_local / P0-1), so
            # comparing against it cannot turn into a compare-against-self.
            _lf = db.session.get(File, r.file_id)
            _db_size = int(_lf.disk_size) if _lf and _lf.disk_size is not None else None
            work.append({
                'kind': 'local_file', 'replica': r, 'node_id': local_node_id,
                'cat': 'files',
                'disk_id': f'{r.file_id}.enc', 'resource_id': r.file_id,
                'cur_size': r.size_bytes, 'cur_checksum': r.checksum, 'cur_verified_at': r.verified_at,
                'sibling_size': int(sib.size_bytes) if sib and sib.size_bytes is not None else None,
                'db_size': _db_size,
                'exp_checksum': exp_sum, 'want_csum': want_csum,
            })

        for r in NoteReplica.query.filter_by(
            node_id=local_node_id, status='synced',
        ).filter(_reverify_clause(NoteReplica)).order_by(*_order_by_nulls_first_asc(NoteReplica.verified_at), db.func.rand()).limit(max_items).all():
            note_obj = db.session.get(Note, r.note_id)
            note_version = int(note_obj.content_version or 1) if note_obj else 1
            exp_sum = note_obj.content_checksum if note_obj else None
            precheck_bad = (
                (r.synced_version or 0) != note_version
                or (r.target_version or 0) not in (0, note_version)
            )
            want_csum = bool(checksum_enabled and not precheck_bad and exp_sum and local_note_csum_budget[0] > 0)
            if want_csum:
                local_note_csum_budget[0] -= 1
            work.append({
                'kind': 'local_note', 'replica': r, 'node_id': local_node_id,
                'cat': 'notes',
                'disk_id': r.note_id, 'resource_id': r.note_id,
                'note_version': note_version, 'note_size': note_obj.size if note_obj else None,
                'synced_version': r.synced_version, 'target_version': r.target_version,
                'cur_checksum': r.checksum, 'cur_verified_at': r.verified_at, 'exp_checksum': exp_sum,
                'precheck_bad': precheck_bad, 'want_csum': want_csum,
            })

        for r in ThumbnailReplica.query.filter_by(
            node_id=local_node_id, status='synced',
        ).filter(_reverify_clause(ThumbnailReplica)).order_by(*_order_by_nulls_first_asc(ThumbnailReplica.verified_at), db.func.rand()).limit(max_items).all():
            ttype = 'e2e' if r.thumb_type == 'e2e' else 'jpg'
            exp_sum = (self._tracked_thumbnail_checksum_hex(r.file_id, r.thumb_type, exclude_node_id=local_node_id)
                       if checksum_enabled else None)
            want_csum = bool(checksum_enabled and exp_sum and local_thumb_csum_budget[0] > 0)
            if want_csum:
                local_thumb_csum_budget[0] -= 1
            sib = ThumbnailReplica.query.filter(
                ThumbnailReplica.file_id == r.file_id,
                ThumbnailReplica.thumb_type == r.thumb_type,
                ThumbnailReplica.status == 'synced',
                ThumbnailReplica.node_id != local_node_id,
                ThumbnailReplica.size_bytes.isnot(None),
            ).order_by(ThumbnailReplica.verified_at.desc()).first()
            work.append({
                'kind': 'local_thumb', 'replica': r, 'node_id': local_node_id,
                'cat': 'thumbnails',
                'disk_id': f'{r.file_id}.{ttype}', 'resource_id': r.file_id,
                'thumb_type': r.thumb_type,
                'cur_size': r.size_bytes, 'cur_checksum': r.checksum, 'cur_verified_at': r.verified_at,
                'sibling_size': int(sib.size_bytes) if sib and sib.size_bytes is not None else None,
                'exp_checksum': exp_sum, 'want_csum': want_csum,
            })

    def _scrub_probe_work(self, work, max_seconds, max_deep_verify_items):
        """Phase B (UNLOCKED): probe every work item. Returns how many objects were deep-verified."""
        # AUDIT FIX F-1 (5th audit): bounded "deep verify" budget. Mutable list so
        # the unlocked Phase-B probe loop can decrement it. Counts how many
        # checksum-incapable remote objects (SSH without sha256sum / S3 multipart
        # composite checksum) are downloaded-back and re-hashed this pass.
        deep_verify_budget = [max(0, int(max_deep_verify_items or 0))]
        deep_verified = 0
        # ─────────────────────────── Phase B (UNLOCKED) ─────────────────────────
        # All remote/local probes happen here WITHOUT holding self._state_lock,
        # so slow/unreachable nodes cannot freeze replication / deletes / health
        # checks / admin node ops.
        # AUDIT FIX M8: enforce an optional wall-clock budget. Previously Phase B
        # had NO aggregate deadline, so a slow/large backend could make a single
        # scrub pass run for many minutes. With the scrub now on its own
        # scheduler job this no longer starves health checks, but a deadline
        # still bounds the pass so verdicts are committed promptly and the next
        # pass resumes from the oldest-verified rows. Items not reached this pass
        # are simply left untouched (their verified_at stays older, so the
        # nulls-first ordering picks them up next pass).
        _scrub_deadline = (time.monotonic() + max_seconds) if max_seconds and max_seconds > 0 else None
        _scrub_budget_hit = False
        local_backend = self._local_backend
        _verified_local_thumb_sizes = {}

        def _verified_local_thumb_size(disk_id, auth_checksum):
            # Size of the local thumbnail ONLY if it hashes to the authoritative
            # checksum; an unverified local copy must never condemn a remote.
            if disk_id not in _verified_local_thumb_sizes:
                size = None
                try:
                    path = local_backend.get_path('thumbnails', disk_id)
                    if path and os.path.isfile(path):
                        if self._sha256_file(path) == auth_checksum:
                            size = os.path.getsize(path)
                        else:
                            self._forget_local_integrity(path)
                            print(f'[SCRUB] Local thumbnail {disk_id} does not match its authoritative '
                                  f'checksum; not using it to judge remote copies')
                except OSError as e:
                    print(f'[SCRUB] Could not verify local thumbnail {disk_id}: {e}')
                _verified_local_thumb_sizes[disk_id] = size
            return _verified_local_thumb_sizes[disk_id]

        for item in work:
            if _scrub_deadline is not None and time.monotonic() > _scrub_deadline:
                if not _scrub_budget_hit:
                    _scrub_budget_hit = True
                    print(f'[SCRUB] Time budget ({max_seconds}s) reached — committing verdicts '
                          f'gathered so far; remaining replicas will be checked next pass')
                # Mark the rest as not-probed so Phase C leaves them untouched.
                item['probe_error'] = None
                item['p_exists'] = None
                item['_skipped_budget'] = True
                continue
            kind = item['kind']
            item['probe_error'] = None
            item['p_exists'] = None
            item['p_size'] = None
            item['p_checksum'] = None
            try:
                if kind.startswith('remote_'):
                    if self._scrub_probe_remote(item, local_backend, _verified_local_thumb_size, deep_verify_budget):
                        deep_verified += 1
                else:
                    cat = item['cat']
                    path = local_backend.get_path(cat, item['disk_id']) if local_backend else None
                    item['local_path'] = path
                    if not path or not os.path.isfile(path):
                        item['p_exists'] = False
                    else:
                        item['p_exists'] = True
                        item['p_size'] = os.path.getsize(path)
                        if item.get('want_csum'):
                            item['p_checksum'] = self._sha256_file(path)
            except Exception as e:
                item['probe_error'] = e
        return deep_verified

    def _scrub_probe_remote(self, item, local_backend, _verified_local_thumb_size, deep_verify_budget):
        """Probe one remote replica (existence, size, checksum; bounded deep verify).
        Returns True when the object was downloaded back and re-hashed."""
        kind = item['kind']
        _deep_verified = False
        backend = item['backend']
        cat = item['cat']
        _want_csum = bool(item.get('want_csum') and hasattr(backend, 'checksum'))
        # S3 COST FIX: for the S3 backend, fetch existence + size +
        # checksum from ONE head_object (via stat()) instead of the
        # previous 2-3 separate HEAD requests (exists_verified + size
        # + checksum). Identical verification coverage, ~2-3x fewer S3
        # HEAD calls per replica per scrub pass. Gated on the concrete
        # type (not hasattr) so duck-typed test mocks still exercise
        # the per-method path.
        _use_stat = isinstance(backend, _S3Backend)
        if _use_stat:
            _st = backend.stat(cat, item['disk_id'], want_checksum=_want_csum)
            item['p_exists'] = _st.get('exists')
            if item['p_exists']:
                item['p_size'] = _st.get('size')
                if _want_csum:
                    item['p_checksum'] = _st.get('checksum')
        elif hasattr(backend, 'exists_verified'):
            item['p_exists'] = backend.exists_verified(cat, item['disk_id'])
        else:
            item['p_exists'] = backend.exists(cat, item['disk_id'])
        if item['p_exists']:
            if not _use_stat:
                item['p_size'] = backend.size(cat, item['disk_id'])
                if _want_csum:
                    item['p_checksum'] = backend.checksum(cat, item['disk_id'])
            if (kind == 'remote_thumb' and item['p_checksum'] is None
                    and item.get('auth_checksum') and local_backend):
                item['exp_size'] = _verified_local_thumb_size(item['disk_id'], item['auth_checksum'])
            # AUDIT FIX F-1 (5th audit): throttled deep verify. When we
            # WANTED a checksum but the backend could not produce one
            # (SSH node without sha256sum/shasum, or an S3 multipart
            # object whose ChecksumSHA256 is a composite "-" value),
            # length-preserving corruption would otherwise be invisible
            # to the scrub forever. For a bounded number of such objects
            # per pass, download the bytes and re-hash locally so the
            # Phase-C verdict can compare against the authoritative
            # checksum. Skip when the size already mismatches (Phase C
            # flags that without spending bandwidth) or the object is
            # absent.
            if (item['p_checksum'] is None and item.get('deep_verify_eligible')
                    and item.get('exp_checksum') and deep_verify_budget[0] > 0
                    and hasattr(backend, 'get')):
                _dv_exp_size = item.get('exp_size')
                if _dv_exp_size is None:
                    _dv_exp_size = item.get('note_size')
                _dv_size_ok = (
                    _dv_exp_size is None or item.get('p_size') is None
                    or int(item['p_size']) == int(_dv_exp_size)
                )
                if _dv_size_ok:
                    _dv_tmp = None
                    try:
                        _dv_dir = (self._app.config['UPLOAD_FOLDER'] if cat == 'files'
                                   else NOTES_DIR if cat == 'notes' else THUMBNAILS_DIR)
                        _dv_fd, _dv_tmp = tempfile.mkstemp(prefix='.scrub_dv_', dir=_dv_dir)
                        os.close(_dv_fd)
                        # The budget caps egress, so a failed download spends it too.
                        deep_verify_budget[0] -= 1
                        backend.get(cat, item['disk_id'], _dv_tmp)
                        item['p_checksum'] = self._sha256_file(_dv_tmp)
                        item['deep_verified'] = True
                        _deep_verified = True
                    except Exception as _dv_err:
                        print(f'[SCRUB] Deep verify download failed for {cat}/{item["disk_id"]} '
                              f'on node {item["node_id"]}: {_dv_err}')
                    finally:
                        if _dv_tmp:
                            try:
                                os.remove(_dv_tmp)
                            except OSError:
                                pass
        return _deep_verified

    @staticmethod
    def _scrub_item_snapshot(item):
        snapshot = {'checksum': item.get('cur_checksum'), 'verified_at': item.get('cur_verified_at')}
        if 'synced_version' in item:
            snapshot.update(synced_version=item['synced_version'], target_version=item['target_version'],
                            node_id=item['node_id'])
        return snapshot

    def _scrub_mark_error(self, stats, item, model, label, reason):
        if item['kind'].startswith('local_') and item.get('local_path'):
            self._forget_local_integrity(item['local_path'])
        # AUDIT FIX F3: do NOT increment error_count here -- corruption
        # detection is not a failed delivery attempt. The conditional
        # UPDATE also guarantees we never clobber a row a concurrent
        # re-upload already moved to 'pending' during the probe window.
        if self._scrub_persist(model, item['replica'], {'status': 'error', 'last_error': f'{self.SCRUB_VERDICT_MARK}{label}: {reason}'[:500]},
                               snapshot=self._scrub_item_snapshot(item)):
            print(f'[SCRUB] {label}: {reason}')
            stats['corrupted'] += 1

    def _scrub_apply_verdicts(self, work, _now, stats):
        """Phase C (locked): apply probe verdicts. Returns the queue of drifted notes for Phase D."""
        _replica_models = {
            'files': FileReplica,
            'notes': NoteReplica,
            'thumbnails': ThumbnailReplica,
        }

        # Drifted notes are self-healed AFTER the lock is released (Phase D):
        # reconcile_note_to_local may download a remote copy. Other items of
        # a queued note are left untouched this pass.
        _heal_queue = []
        _heal_pending_ids = set()

        def _heal_note(item, model, label, reason):
            # Reconciliation trusts current replica metadata. Invalidate a failed
            # physical copy first, so the next cycle rechecks the bytes instead.
            if not item.get('precheck_bad'):
                if item.get('local_path'):
                    self._forget_local_integrity(item['local_path'])
                values = {'status': 'missing', 'verified_at': None, 'checksum_verified': False,
                          'last_error': f'{self.SCRUB_VERDICT_MARK}{label}: {reason}'[:500]}
                if self._scrub_persist(model, item['replica'], values, snapshot=self._scrub_item_snapshot(item)):
                    print(f'[SCRUB] {label}: {reason}')
                    stats['corrupted'] += 1
                return
            _heal_pending_ids.add(item['resource_id'])
            _heal_queue.append((item, model, label, reason))

        probe_errors = []
        self._state_lock.acquire()
        try:
            for item in work:
                kind = item['kind']
                model = (_replica_models['files'] if 'file' in kind else
                         _replica_models['notes'] if 'note' in kind else
                         _replica_models['thumbnails'])
                try:
                    if item.get('_skipped_budget'):
                        # AUDIT FIX M8: this replica was not probed because the
                        # Phase B time budget elapsed. Leave it completely
                        # untouched (do NOT treat the absent probe as "missing")
                        # so the next pass picks it up via the nulls-first order.
                        continue
                    if item.get('probe_error') is not None:
                        # Probe raised (e.g. node unreachable mid-cycle) -- leave
                        # the replica as-is; health checks and the next cycle
                        # handle node availability. Do not penalize a healthy
                        # replica for a transient connectivity blip.
                        probe_errors.append(f'{kind} {item["disk_id"]} on node {item["node_id"]}: {item["probe_error"]}')
                        continue

                    # ===== FILE (remote or local) =====
                    if kind in ('remote_file', 'local_file'):
                        self._scrub_file_verdict(item, model, kind, _now, stats)
                        continue

                    # ===== THUMBNAIL (remote or local) =====
                    if kind in ('remote_thumb', 'local_thumb'):
                        self._scrub_thumbnail_verdict(item, model, kind, _now, stats)
                        continue

                    # ===== NOTE (remote or local) =====
                    if kind in ('remote_note', 'local_note'):
                        self._scrub_note_verdict(item, model, kind, _now, stats, _heal_note, _heal_pending_ids)
                        continue
                except Exception as e:
                    print(f'[SCRUB] Error applying verdict for {kind} {item.get("disk_id")}: {e}')
                    try:
                        db.session.rollback()
                    except Exception:
                        pass
        except Exception as e:
            print(f'[SCRUB] Integrity scrub failed: {e}')
            try:
                db.session.rollback()
            except Exception:
                pass
        finally:
            try:
                self._state_lock.release()
            except RuntimeError:
                pass
        if probe_errors:
            print(f'[SCRUB] {len(probe_errors)} probe error(s) left untouched this pass; first: {probe_errors[0]}')
        return _heal_queue

    def _scrub_file_verdict(self, item, model, kind, _now, stats):
        if not item.get('p_exists'):
            label = 'MISSING LOCAL FILE' if kind == 'local_file' else 'MISSING FILE REPLICA'
            self._scrub_mark_error(stats, item, model, label, f'{item["resource_id"]} on node {item["node_id"]}')
            return
        # AUDIT FIX (M1 local size coverage): for the local-file
        # audit, prefer a verified remote sibling's size but fall
        # back to the DB-authoritative File.disk_size so single-node
        # local truncation is detected (mirrors the read path's
        # _verify_local_file_integrity size check).
        if kind == 'local_file':
            exp_size = item.get('sibling_size')
            if exp_size is None:
                exp_size = item.get('db_size')
        else:
            exp_size = item.get('exp_size')
        p_size = item.get('p_size')
        if exp_size is not None and p_size is None:
            print(f'[SCRUB] File size probe indeterminate for {item["disk_id"]} on node {item["node_id"]}')
            return
        if exp_size is not None and p_size is not None and int(p_size) != int(exp_size):
            label = 'LOCAL FILE SIZE MISMATCH' if kind == 'local_file' else 'FILE SIZE MISMATCH'
            self._scrub_mark_error(stats, item, model, label,
                        f'{item["resource_id"]} on node {item["node_id"]} expected {exp_size} bytes, got {p_size}')
            return
        if item.get('want_csum') and item.get('p_checksum') and item.get('exp_checksum'):
            if item['p_checksum'] != item['exp_checksum']:
                label = 'LOCAL FILE CHECKSUM MISMATCH' if kind == 'local_file' else 'FILE CHECKSUM MISMATCH'
                self._scrub_mark_error(stats, item, model, label,
                            f'{item["resource_id"]} on node {item["node_id"]} expected {item["exp_checksum"][:16]}..., got {item["p_checksum"][:16]}...')
                return
            stats['checksum_verified'] += 1
        vals = {'verified_at': _now}
        if p_size is not None and (item.get('cur_size') is None or int(item['cur_size']) != int(p_size)):
            vals['size_bytes'] = int(p_size)
            stats['metadata_fixed'] += 1
        if item.get('p_checksum') and item.get('cur_checksum') != item['p_checksum']:
            vals['checksum'] = item['p_checksum']
            stats['metadata_fixed'] += 1
        # AUDIT FIX (size-only replicas excluded from failover):
        # the scrub is where an unverified replica EARNS its trust.
        # A hash we computed/read for this object and matched
        # against the authoritative value promotes the row to
        # checksum_verified=True, so it becomes usable as evidence
        # for destructive redundancy decisions.
        if item.get('want_csum') and item.get('p_checksum') and item.get('exp_checksum'):
            vals['checksum_verified'] = True
        if self._scrub_persist(model, item['replica'], vals, snapshot=self._scrub_item_snapshot(item)):
            stats['audited'] += 1
            if kind == 'local_file':
                stats['local_audited'] += 1
        return

    def _scrub_thumbnail_verdict(self, item, model, kind, _now, stats):
        if not item.get('p_exists'):
            label = 'MISSING LOCAL THUMBNAIL' if kind == 'local_thumb' else 'MISSING THUMBNAIL REPLICA'
            self._scrub_mark_error(stats, item, model, label, f'{item["disk_id"]} on node {item["node_id"]}')
            return
        if kind == 'local_thumb':
            exp_size = item.get('sibling_size')
        elif item.get('p_checksum') and item.get('exp_checksum'):
            exp_size = None  # the authoritative checksum below decides
        else:
            exp_size = item.get('exp_size')  # verified-local size or None
        p_size = item.get('p_size')
        if exp_size is not None and p_size is None:
            print(f'[SCRUB] Thumbnail size probe indeterminate for {item["disk_id"]} on node {item["node_id"]}')
            return
        if exp_size is not None and p_size is not None and int(p_size) != int(exp_size):
            label = 'LOCAL THUMBNAIL SIZE MISMATCH' if kind == 'local_thumb' else 'THUMBNAIL SIZE MISMATCH'
            self._scrub_mark_error(stats, item, model, label,
                        f'{item["disk_id"]} on node {item["node_id"]} expected {exp_size} bytes, got {p_size}')
            return
        if item.get('want_csum') and item.get('p_checksum') and item.get('exp_checksum'):
            if item['p_checksum'] != item['exp_checksum']:
                label = 'LOCAL THUMBNAIL CHECKSUM MISMATCH' if kind == 'local_thumb' else 'THUMBNAIL CHECKSUM MISMATCH'
                self._scrub_mark_error(stats, item, model, label,
                            f'{item["disk_id"]} on node {item["node_id"]} expected {item["exp_checksum"][:16]}..., got {item["p_checksum"][:16]}...')
                return
            stats['checksum_verified'] += 1
        vals = {'verified_at': _now}
        if p_size is not None and (item.get('cur_size') is None or int(item['cur_size']) != int(p_size)):
            vals['size_bytes'] = int(p_size)
            stats['metadata_fixed'] += 1
        if item.get('p_checksum') and item.get('cur_checksum') != item['p_checksum']:
            vals['checksum'] = item['p_checksum']
            stats['metadata_fixed'] += 1
        # AUDIT FIX (size-only replicas excluded from failover):
        # the scrub is where an unverified replica EARNS its trust.
        # A hash we computed/read for this object and matched
        # against the authoritative value promotes the row to
        # checksum_verified=True, so it becomes usable as evidence
        # for destructive redundancy decisions.
        if item.get('want_csum') and item.get('p_checksum') and item.get('exp_checksum'):
            vals['checksum_verified'] = True
        if self._scrub_persist(model, item['replica'], vals, snapshot=self._scrub_item_snapshot(item)):
            stats['audited'] += 1
            if kind == 'local_thumb':
                stats['local_audited'] += 1
        return

    def _scrub_note_verdict(self, item, model, kind, _now, stats, _heal_note, _heal_pending_ids):
        nid = item['resource_id']
        if nid in _heal_pending_ids:
            return
        if item.get('precheck_bad'):
            label = ('LOCAL NOTE VERSION MISMATCH' if kind == 'local_note'
                     else 'STALE NOTE VERSION/CHECKSUM')
            _heal_note(item, model, label, f'{nid} on node {item["node_id"]} drifted from canonical v{item.get("note_version")}')
            return
        if item.get('p_exists') is None:
            return
        if not item['p_exists']:
            label = 'MISSING LOCAL NOTE' if kind == 'local_note' else 'MISSING NOTE REPLICA'
            _heal_note(item, model, label, f'{nid} on node {item["node_id"]}')
            return
        p_size = item.get('p_size')
        nsize = item.get('note_size')
        if nsize is not None and p_size is None:
            print(f'[SCRUB] Note size probe indeterminate for {item["disk_id"]} on node {item["node_id"]}')
            return
        if p_size is not None and nsize is not None and int(p_size) != int(nsize):
            label = 'LOCAL NOTE SIZE MISMATCH' if kind == 'local_note' else 'NOTE SIZE MISMATCH'
            _heal_note(item, model, label, f'{nid} on node {item["node_id"]} expected {nsize} bytes, got {p_size}')
            return
        if item.get('want_csum') and item.get('p_checksum') and item.get('exp_checksum'):
            if item['p_checksum'] != item['exp_checksum']:
                label = 'LOCAL NOTE CHECKSUM MISMATCH' if kind == 'local_note' else 'NOTE CHECKSUM MISMATCH'
                _heal_note(item, model, label, f'{nid} on node {item["node_id"]} checksum drift')
                return
            stats['checksum_verified'] += 1
        elif kind == 'remote_note' and item.get('exp_checksum') and item.get('cur_checksum') != item['exp_checksum']:
            # NOTE CHECKSUM UNKNOWN: recorded checksum disagrees
            # with the canonical and we could not verify remotely.
            self._scrub_mark_error(stats, item, model, 'NOTE CHECKSUM UNKNOWN',
                        f'{nid} on node {item["node_id"]} lacks a verified checksum for the current version')
            return
        vals = {'verified_at': _now}
        if item.get('p_checksum') and item.get('cur_checksum') != item['p_checksum']:
            vals['checksum'] = item['p_checksum']
            stats['metadata_fixed'] += 1
        # AUDIT FIX (size-only replicas excluded from failover):
        # promote a hash-confirmed note replica to verified.
        if item.get('want_csum') and item.get('p_checksum') and item.get('exp_checksum'):
            vals['checksum_verified'] = True
        if self._scrub_persist(model, item['replica'], vals, snapshot=self._scrub_item_snapshot(item)):
            stats['audited'] += 1
            if kind == 'local_note':
                stats['local_audited'] += 1
        return

    def _scrub_heal_notes(self, _heal_queue, _now, stats):
        """Phase D (UNLOCKED): self-heal drifted notes from the local copy, else mark them error."""
        _healed_note_ids = set()
        for item, model, label, reason in _heal_queue:
            nid = item['resource_id']
            if nid in _healed_note_ids:
                continue
            try:
                repaired = self.reconcile_note_to_local(nid, verified_at=_now)
                if repaired:
                    # Reconciliation only stages ORM mutations. Commit before
                    # claiming a heal so a later failure cannot roll it back.
                    db.session.commit()
                    if repaired.get('size_changed'):
                        stats['metadata_fixed'] += 1
                    _healed_note_ids.add(nid)
                    stats['note_self_healed'] += 1
                    continue
                with self._state_lock:
                    self._scrub_mark_error(stats, item, model, label, reason)
            except Exception as e:
                print(f'[SCRUB] Note self-heal failed for {nid}: {e}')
                try:
                    db.session.rollback()
                except Exception:
                    pass
