class _StorageManagerReplicationCycle:

    # A DB/in-memory node-set mismatch that refresh_backends() cannot resolve
    # (an enabled node whose backend fails to build) is re-refreshed at most
    # this often for the same mismatch instead of on every 10s cycle.
    STALE_BACKEND_REFRESH_INTERVAL_SECONDS = 300

    # A 'missing' replica (no source anywhere when last checked) is re-checked
    # this often, so a source that comes back (remounted volume, restored node)
    # is picked up instead of the row staying missing forever.
    MISSING_REPLICA_RETRY_COOLDOWN = timedelta(hours=1)

    # A stale note whose reconcile failed is not retried for this long.
    STALE_NOTE_RETRY_BACKOFF_SECONDS = 600

    @staticmethod
    def _has_replication_target(enabled_nodes):
        """True when some enabled node is not the local disk. Local disk is
        always a source (canonical node or relay staging), so ONE remote node is
        enough: a disabled local node plus one S3 node is the relay topology,
        and requiring two enabled nodes left its uploads on local disk forever."""
        return any(n.node_type != 'local' for n in enabled_nodes)

    def _reconcile_notes_unlocked(self):
        """Note reconciliation for the replication cycle, run WITHOUT
        self._state_lock. reconcile_note_to_local falls back to downloading a
        remote copy when the local note is missing or stale, so it must not
        hold the lock (the HTTP note routes already call it unlocked). Covers
        notes missing a replica row on an enabled node, stale replica state,
        and errored replicas past their retry cooldown. Returns the note ids
        self-healed from the error set so Phase-A triage skips their remaining
        error rows."""
        healed_error_note_ids = set()
        try:
            enabled_nodes = StorageNode.query.filter_by(is_enabled=True).all()
            if not self._has_replication_target(enabled_nodes):
                return healed_error_note_ids
            enabled_node_ids = [n.id for n in enabled_nodes]
            _preset_name, _preset = self._get_replication_preset()
            _batch_size = _preset['batch']

            def _reconcile(nid, verified_at):
                try:
                    repaired = self.reconcile_note_to_local(nid, verified_at=verified_at)
                    db.session.commit()
                    return repaired
                except Exception as e:
                    print(f'[REPLICATION] Note reconciliation failed for {nid}: {e}')
                    try:
                        db.session.rollback()
                    except Exception:
                        pass
                    return None

            # Notes missing a replica row on some enabled node (anti-join; a
            # fully-tracked note's drift is handled by the stale pass below and
            # its failures by error triage). Reconcile from the authoritative
            # copy; if that is impossible, create the missing rows 'pending'.
            missing_note_rows = {}
            for nid, node_id in db.session.query(Note.id, StorageNode.id).join(
                StorageNode, StorageNode.id.in_(enabled_node_ids)
            ).outerjoin(NoteReplica, db.and_(
                NoteReplica.note_id == Note.id, NoteReplica.node_id == StorageNode.id,
            )).filter(NoteReplica.id.is_(None)).all():
                missing_note_rows.setdefault(nid, []).append(node_id)
            if missing_note_rows:
                _skip_n = set(missing_note_rows) & {
                    r[0] for r in db.session.query(PendingRemoteDelete.file_id)
                        .filter(PendingRemoteDelete.category == 'notes').all()
                }
                if _skip_n:
                    print(f'[REPLICATION] Skipping replica-row reconciliation for {len(_skip_n)} note(s) '
                          f'with pending remote deletes (tombstone guard)')
                healed_n = 0
                healed_note_rows = 0
                for nid in sorted(set(missing_note_rows) - _skip_n):
                    if _reconcile(nid, datetime.now(timezone.utc)):
                        healed_n += 1
                        continue
                    try:
                        note_obj = db.session.get(Note, nid)
                        if note_obj is None:
                            continue
                        note_version = int(note_obj.content_version or 1)
                        for node_id in missing_note_rows[nid]:
                            db.session.add(NoteReplica(
                                note_id=nid,
                                node_id=node_id,
                                status='pending',
                                target_version=note_version,
                            ))
                        db.session.commit()
                        healed_n += 1
                        healed_note_rows += len(missing_note_rows[nid])
                    except Exception as e:
                        print(f'[REPLICATION] Failed to create missing note replica rows for {nid}: {e}')
                        try:
                            db.session.rollback()
                        except Exception:
                            pass
                if healed_note_rows:
                    print(f'[REPLICATION] Reconciled {healed_note_rows} missing note replica row(s) across {healed_n} note(s)')

            # AUDIT FIX (stale-note retry storm): ORDER BY plus a keyset cursor
            # rotate the capped batch, and a note whose reconcile failed waits
            # out STALE_NOTE_RETRY_BACKOFF_SECONDS instead of being retried
            # (possibly with a remote download) on every 10s cycle.
            import time as _time
            _mono = _time.monotonic()
            _stale_backoff = {nid: until for nid, until in getattr(self, '_stale_note_backoff', {}).items()
                              if until > _mono}
            self._stale_note_backoff = _stale_backoff
            _stale_limit = max(_batch_size * 10, 50)
            _stale_cursor = getattr(self, '_stale_note_cursor', None)
            stale_query = db.session.query(Note.id).join(
                NoteReplica, NoteReplica.note_id == Note.id
            ).filter(
                db.or_(
                    NoteReplica.target_version.is_(None),
                    NoteReplica.target_version != Note.content_version,
                    db.and_(
                        NoteReplica.status == 'synced',
                        db.or_(
                            NoteReplica.synced_version.is_(None),
                            NoteReplica.synced_version != Note.content_version,
                            db.and_(
                                Note.content_checksum.isnot(None),
                                NoteReplica.checksum.isnot(None),
                                NoteReplica.checksum != Note.content_checksum,
                            ),
                        ),
                    ),
                )
            )
            if _stale_cursor is not None:
                stale_query = stale_query.filter(Note.id > _stale_cursor)
            stale_note_ids = [nid for (nid,) in stale_query.distinct().order_by(Note.id).limit(_stale_limit).all()]
            self._stale_note_cursor = stale_note_ids[-1] if len(stale_note_ids) >= _stale_limit else None
            repaired_stale_notes = 0
            for nid in stale_note_ids:
                if nid in _stale_backoff:
                    continue
                if _reconcile(nid, datetime.now(timezone.utc)):
                    repaired_stale_notes += 1
                else:
                    _stale_backoff[nid] = _mono + self.STALE_NOTE_RETRY_BACKOFF_SECONDS
            if repaired_stale_notes > 0:
                print(f'[REPLICATION] Re-queued {repaired_stale_notes} stale note replication state entrie(s)')

            # AUDIT FIX (note self-heal backoff): only errored replicas past the
            # 5-minute cooldown and below the retry cap are reconciled, so a
            # persistently-unhealable note is not re-hashed every cycle.
            _now = datetime.now(timezone.utc)
            _error_cooldown = timedelta(minutes=5)
            _tried = set()
            for nid, verified_at in db.session.query(NoteReplica.note_id, NoteReplica.verified_at).filter(
                NoteReplica.status == 'error',
                db.func.coalesce(NoteReplica.error_count, 0) < self.MAX_ERROR_RETRIES,
            ).all():
                if nid in _tried:
                    continue
                if verified_at and (_now - _utc_aware(verified_at)) < _error_cooldown:
                    continue
                _tried.add(nid)
                repaired = _reconcile(nid, _now)
                if repaired:
                    healed_error_note_ids.add(nid)
                    print(
                        f'[REPLICATION] Self-healed note {nid} from local '
                        f'({repaired["local_size"]} bytes, reset {repaired["remote_reset"]} remote replicas)'
                    )
            if healed_error_note_ids:
                print(f'[REPLICATION] Self-healed {len(healed_error_note_ids)} note(s) from local authoritative data')

            # A transient storage incident can leave no synced source in the
            # DB. Probe the oldest due notes outside the manager state lock.
            due = db.session.query(NoteReplica.note_id).join(
                StorageNode, StorageNode.id == NoteReplica.node_id).join(Note, Note.id == NoteReplica.note_id).filter(
                self._missing_retry_due(NoteReplica, _now), StorageNode.is_enabled == True,
                StorageNode.id.in_(list(self._backend_state_snapshot()[0])),
                StorageNode.status.notin_(('offline', 'error', 'draining')),
                ~db.session.query(PendingRemoteDelete.id).filter(
                    PendingRemoteDelete.category == 'notes', PendingRemoteDelete.file_id == NoteReplica.note_id).exists(),
            ).group_by(NoteReplica.note_id).order_by(
                db.func.min(NoteReplica.verified_at), NoteReplica.note_id).limit(min(_batch_size, 10)).all()
            for (nid,) in due:
                try:
                    self._retry_missing_note(nid, _now)
                except Exception as e:
                    db.session.rollback()
                    print(f'[REPLICATION] Missing note recovery failed for {nid}: {type(e).__name__}')
        except Exception as e:
            print(f'[REPLICATION] Note reconciliation pass failed: {e}')
            try:
                db.session.rollback()
            except Exception:
                pass
        return healed_error_note_ids

    _REPLICA_MODELS = {'files': FileReplica, 'notes': NoteReplica, 'thumbnails': ThumbnailReplica}

    # (category, replica_id) of transfers that outlived their cycle's wait
    # budget. Their rows stay 'syncing' (the interrupted-syncing reset skips
    # them) until _apply_late_replication_result has applied the result.
    _late_replication_lock = threading.Lock()
    _late_replication_rows = set()

    # (workers, ThreadPoolExecutor) reused by every Phase B; see _replication_pool_for.
    _replication_pool_lock = threading.Lock()
    _replication_pool = None

    def _replication_pool_for(self, workers):
        """The persistent Phase B pool, replaced when the worker count changes.
        A new pool per cycle meant new threads, so every cycle re-opened each
        SSH node's per-thread connections."""
        from concurrent.futures import ThreadPoolExecutor
        with self._replication_pool_lock:
            current = self._replication_pool
            if current is not None and current[0] == workers:
                return current[1]
            if current is not None:
                current[1].shutdown(wait=False)
            pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix='replication')
            self._replication_pool = (workers, pool)
            return pool

    def _discard_replication_pool(self, pool):
        with self._replication_pool_lock:
            if self._replication_pool is not None and self._replication_pool[1] is pool:
                self._replication_pool = None
        pool.shutdown(wait=False, cancel_futures=True)

    def _run_replication_cycle_locked(self):
        """Run one replication cycle — copy pending files/notes/thumbnails.
        Uses a thread pool for parallel replication to multiple nodes simultaneously.

        The state lock is acquired here for Phase A (setup) and Phase C
        (finalize), and *released* around Phase B (per-item network I/O) so
        long-running transfers don't block deferred deletes, health checks,
        or admin actions. See run_replication_cycle docstring."""
        import time as _time
        _cycle_start = _time.monotonic()
        # AUDIT FIX (remote I/O under the state lock): note reconciliation can
        # download a remote copy, so it runs before Phase A takes the lock.
        self._check_backends_freshness()
        _healed_note_ids = self._reconcile_notes_unlocked()
        try:
            self._retry_missing_files_unlocked()
        except Exception as e:
            db.session.rollback()
            print(f'[REPLICATION] Missing file recovery failed: {type(e).__name__}')
        self._state_lock.acquire()
        _lock_held = True
        try:
            _nodes = self._replication_cycle_nodes()
            if _nodes is None:
                return
            enabled_nodes, cycle_backends, cycle_local_backend = _nodes

            # Read pacing config from admin setting
            _preset_name, _preset = self._get_replication_preset()
            _batch_size = _preset['batch']
            _item_delay = _preset['delay']

            # Read replication source mode and primary node
            _source_mode = self._get_replication_source_mode()
            _primary_id = self._get_primary_node_id()

            # Read parallel workers config and checksum setting
            _num_workers = self._get_replication_workers()
            _verify_checksum = self._is_checksum_enabled()
            _use_threads = _num_workers > 1

            self._reset_interrupted_syncing_replicas()
            self._clean_orphan_replicas()
            _remote_max_bytes = _remote_backup_max_bytes(fresh=True)
            if self._drop_local_only_replicas(_remote_max_bytes):
                db.session.commit()
            _enabled_node_ids = [node.id for node in enabled_nodes]
            self._heal_missing_file_replica_rows(_enabled_node_ids, _remote_max_bytes)

            # Note replica rows, stale note state and note self-heal are handled
            # by _reconcile_notes_unlocked() before this phase took the lock.

            self._heal_missing_thumbnail_replica_rows(_enabled_node_ids, _remote_max_bytes)
            self._triage_error_replicas(cycle_local_backend, _healed_note_ids)

            _succeeded_targets = set()  # Track target nodes that accepted writes (proves online)
            _active_node_ids = {
                n.id for n in enabled_nodes
                if n.status not in ('offline', 'error') and n.id in cycle_backends
            }
            # AUDIT FIX (single-copy residency was invisible): a node excluded
            # here receives NOTHING, for as long as it stays offline/error, with
            # no bound and previously no notice. Report the exclusion (throttled
            # via the audit interval) so an operator can see that replication is
            # not merely idle but blocked.
            self._warn_excluded_nodes(enabled_nodes, _active_node_ids)
            if not _active_node_ids:
                return

            _work_items, _thread_args = self._gather_replication_work(_active_node_ids, _batch_size)
            if not _work_items:
                self._audit_single_copy_payloads()
                return

            # Mark all items as 'syncing' before starting (main thread only, safe)
            for replica, _cat, _iid, _did in _work_items:
                replica.status = 'syncing'
            db.session.commit()

            # Release ORM objects — all further access uses _thread_args (plain data)
            del _work_items

            def _do_replicate(thread_tuple):
                return self._replicate_work_item(thread_tuple, _source_mode, _primary_id, _verify_checksum, _use_threads)

            def _update_replica_status(replica_id, category, res):
                return self._apply_replication_result(replica_id, category, res, cycle_local_backend, _succeeded_targets)

            # ──────────────────────────────────────────────────────
            # Release the state lock BEFORE Phase B (per-item network I/O).
            # Items have been committed as 'syncing' above, so no other code
            # path will redundantly pick them up. Releasing the lock here
            # unblocks process_pending_remote_deletes, health_check_all,
            # add_node, remove_node, and admin actions during long transfers
            # — previously these were all starved for up to _CYCLE_TIMEOUT (15min).
            # ──────────────────────────────────────────────────────
            try:
                self._state_lock.release()
                _lock_held = False
            except RuntimeError:
                pass  # Not held — shouldn't happen but guard against re-entry

            # Execute replication — parallel if workers > 1, sequential otherwise
            if _use_threads:
                # The pool persists, so its threads keep their SSH connections
                # between cycles; the backend closes them once idle.
                replicated, errors, _timed_out = self._replicate_in_pool(
                    _thread_args, _do_replicate, _update_replica_status, _cycle_start, _item_delay, _num_workers)
            else:
                replicated, errors, _timed_out = self._replicate_sequentially(
                    _thread_args, _do_replicate, _update_replica_status, _cycle_start, _item_delay)

            # ──────────────────────────────────────────────────────
            # Re-acquire the state lock for Phase C (finalize: online promotion).
            # This is a quick DB-only phase so blocking is brief.
            # ──────────────────────────────────────────────────────
            self._state_lock.acquire()
            _lock_held = True

            self._promote_nodes_after_writes(_succeeded_targets)
            # AUDIT FIX (single-copy residency was invisible): audit + alert on
            # under-replicated payloads and permanently-parked replicas. Self-
            # throttled to SINGLE_COPY_AUDIT_INTERVAL_SECONDS, so calling it on
            # every 10s cycle is cheap.
            self._audit_single_copy_payloads()
            self._log_replication_cycle(_cycle_start, replicated, errors, _timed_out,
                                        _use_threads, _num_workers, _verify_checksum, cycle_backends)
        except Exception as e:
            print(f'[REPLICATION] Cycle failed: {e}')
            try:
                db.session.rollback()
            except Exception:
                pass
        finally:
            # Always release the lock on exit, regardless of whether Phase B
            # raised mid-flight (in which case _lock_held may be False —
            # avoid double-release).
            if _lock_held:
                try:
                    self._state_lock.release()
                except RuntimeError:
                    pass

    def _replication_cycle_nodes(self):
        """Enabled nodes and a backend snapshot for this cycle, refreshed when another worker
        changed the node set. Returns None when there is no second node to replicate to."""
        import time as _time
        enabled_nodes = StorageNode.query.filter_by(is_enabled=True).all()
        if not self._has_replication_target(enabled_nodes):
            return None

        # Detect backend staleness (another worker may have added/removed nodes)
        db_node_ids = {n.id for n in enabled_nodes}
        cycle_backends, cycle_local_backend, cycle_local_node_id, _cycle_version = self._backend_state_snapshot()
        mem_node_ids = set(cycle_backends.keys())
        if (_cycle_version != self._read_backends_version() or any(
                getattr(cycle_backends.get(n.id), '_node_generation', None) not in (None, self._node_generation(n))
                for n in enabled_nodes)):
            self.refresh_backends()
            cycle_backends, cycle_local_backend, cycle_local_node_id, _cycle_version = self._backend_state_snapshot()
        elif db_node_ids != mem_node_ids:
            _mismatch = (frozenset(db_node_ids), frozenset(mem_node_ids))
            _last_refresh = getattr(self, '_stale_backend_refresh', None)
            if (_last_refresh is None or _last_refresh[0] != _mismatch
                    or _time.monotonic() - _last_refresh[1] >= self.STALE_BACKEND_REFRESH_INTERVAL_SECONDS):
                self._stale_backend_refresh = (_mismatch, _time.monotonic())
                print(f'[REPLICATION] Backend state stale (DB: {sorted(db_node_ids)}, mem: {sorted(mem_node_ids)}), refreshing...')
                self.refresh_backends()
                # Re-query after refresh
                enabled_nodes = StorageNode.query.filter_by(is_enabled=True).all()
                if not self._has_replication_target(enabled_nodes):
                    return None
                cycle_backends, cycle_local_backend, cycle_local_node_id, _cycle_version = self._backend_state_snapshot()
        return enabled_nodes, cycle_backends, cycle_local_backend

    def _reset_interrupted_syncing_replicas(self):
        # Reset interrupted 'syncing' replicas back to 'pending' (e.g. after a restart),
        # except rows whose late transfer result is still awaited.
        with self._late_replication_lock:
            _late_rows = set(self._late_replication_rows)
        _stale_syncing = 0
        for category, model in self._REPLICA_MODELS.items():
            query = model.query.filter(model.status == 'syncing')
            _late_ids = [rid for cat, rid in _late_rows if cat == category]
            if _late_ids:
                query = query.filter(model.id.notin_(_late_ids))
            if query.count():
                _stale_syncing += query.update({'status': 'pending'}) or 0
        if _stale_syncing > 0:
            db.session.commit()
            print(f'[REPLICATION] Reset {_stale_syncing} interrupted syncing replica(s) to pending')

    def _clean_orphan_replicas(self):
        # Clean up orphan replicas (file/note/thumbnail deleted but replica rows remain)
        orphan_file_replicas = FileReplica.query.filter(
            ~FileReplica.file_id.in_(db.session.query(File.id))
        ).all()
        if orphan_file_replicas:
            for r in orphan_file_replicas:
                db.session.delete(r)
            print(f'[REPLICATION] Cleaned {len(orphan_file_replicas)} orphan file replicas')
        orphan_note_replicas = NoteReplica.query.filter(
            ~NoteReplica.note_id.in_(db.session.query(Note.id))
        ).all()
        if orphan_note_replicas:
            for r in orphan_note_replicas:
                db.session.delete(r)
            print(f'[REPLICATION] Cleaned {len(orphan_note_replicas)} orphan note replicas')
        orphan_thumb_replicas = ThumbnailReplica.query.filter(
            ~ThumbnailReplica.file_id.in_(db.session.query(File.id))
        ).all()
        if orphan_thumb_replicas:
            for r in orphan_thumb_replicas:
                db.session.delete(r)
            print(f'[REPLICATION] Cleaned {len(orphan_thumb_replicas)} orphan thumbnail replicas')
        # Also clean up thumbnail replicas for files that no longer have thumbnails
        # AUDIT FIX (stale thumb_type row could destroy an un-regenerable E2E
        # thumbnail): this sweep used to delete EVERY ThumbnailReplica row of
        # a file whose has_thumbnail flag was False. Combined with the triage
        # below (which cleared that flag from a stale row of the OTHER
        # thumb_type), a Fernet->E2E conversion produced this chain: the
        # leftover '.jpg' rows point at an object that no longer exists ->
        # the scrub marks them 'error' -> triage sees has_source=False and
        # clears has_thumbnail -> this sweep deletes the HEALTHY '.e2e' rows
        # too. E2E thumbnails cannot be regenerated server-side, so that was
        # permanent, unrecoverable loss.
        # We now never delete tracking for a replica we still believe holds a
        # payload: only non-'synced' rows are reaped here. A 'synced' row on a
        # file claiming no thumbnail is a contradiction that the scrub must
        # resolve first (it will mark the row 'error' if the object is really
        # gone, after which this sweep reaps it).
        _no_thumb_ids = db.session.query(File.id).filter_by(has_thumbnail=False)
        _stale_thumb_replicas = ThumbnailReplica.query.filter(
            ThumbnailReplica.file_id.in_(_no_thumb_ids),
            ThumbnailReplica.status != 'synced',
        ).all()
        if _stale_thumb_replicas:
            for r in _stale_thumb_replicas:
                db.session.delete(r)
            print(f'[REPLICATION] Cleaned {len(_stale_thumb_replicas)} stale thumbnail replicas (file has_thumbnail=False)')
        _contradictory_thumb_replicas = ThumbnailReplica.query.filter(
            ThumbnailReplica.file_id.in_(_no_thumb_ids),
            ThumbnailReplica.status == 'synced',
        ).count()
        if _contradictory_thumb_replicas:
            print(f'[REPLICATION] [WARNING] {_contradictory_thumb_replicas} SYNCED thumbnail replica row(s) '
                  f'belong to file(s) with has_thumbnail=False — keeping the tracking rows so a live '
                  f'payload can never be orphaned; the integrity scrub will resolve them')

        # Clean up replicas pointing to deleted/non-existent storage nodes
        _valid_node_ids = db.session.query(StorageNode.id)
        _orphan_node_file = FileReplica.query.filter(~FileReplica.node_id.in_(_valid_node_ids)).all()
        _orphan_node_note = NoteReplica.query.filter(~NoteReplica.node_id.in_(_valid_node_ids)).all()
        _orphan_node_thumb = ThumbnailReplica.query.filter(~ThumbnailReplica.node_id.in_(_valid_node_ids)).all()
        _orphan_node_total = len(_orphan_node_file) + len(_orphan_node_note) + len(_orphan_node_thumb)
        if _orphan_node_total:
            for r in _orphan_node_file:
                db.session.delete(r)
            for r in _orphan_node_note:
                db.session.delete(r)
            for r in _orphan_node_thumb:
                db.session.delete(r)
            print(f'[REPLICATION] Cleaned {_orphan_node_total} replica(s) referencing non-existent storage nodes '
                  f'(file={len(_orphan_node_file)}, note={len(_orphan_node_note)}, thumb={len(_orphan_node_thumb)})')

        # Persist orphan replica cleanup before proceeding to self-healing
        if orphan_file_replicas or orphan_note_replicas or orphan_thumb_replicas or _orphan_node_total:
            db.session.commit()

    def _replica_expected_clause(self, max_bytes=None):
        """SQL: this StorageNode should hold this File (every file on the local
        node, files the remote backup policy allows on a remote one)."""
        return db.or_(
            StorageNode.node_type == 'local',
            StorageNode.id == self._backend_state_snapshot()[2],
            _remote_backup_clause(max_bytes) == 1,
        )

    def _resume_local_evictions(self, model, checksum, max_bytes):
        """An eviction only applies to that payload and while remote backup is allowed."""
        ids = [rid for (rid,) in db.session.query(model.id).join(File, File.id == model.file_id).filter(
            model.status == 'evicted',
            db.or_(model.checksum.is_distinct_from(checksum), _remote_backup_clause(max_bytes) == 0),
        ).all()]
        for chunk in _in_chunks(ids):
            model.query.filter(model.id.in_(chunk), model.status == 'evicted').update(
                {model.status: 'pending', model.checksum: None}, synchronize_session=False)
        if ids:
            db.session.commit()

    def _heal_missing_file_replica_rows(self, _enabled_node_ids, max_bytes=None):
        self._resume_local_evictions(FileReplica, File.payload_checksum, max_bytes)
        # Self-heal: create missing replica rows for any enabled node, even
        # when the file already has at least one replica row.
        #
        # KNOWN BENIGN RACE (M2): stage_payload_deletes() (the HTTP delete
        # path) does NOT hold _state_lock and runs in its own transaction. If
        # a delete is staged-but-not-yet-committed while this self-heal runs,
        # the tombstone below is not yet visible AND the File row still
        # exists, so this loop can re-create a replica row for a file that is
        # about to be deleted. That transient orphan row is harmless: the
        # caller's commit removes the File row, and the orphan-replica cleanup
        # at the top of the very next cycle (~FileReplica.file_id.in_(File.id))
        # reaps it. We accept this eventual-consistency window deliberately
        # rather than taking _state_lock on every delete (which would
        # serialize all deletes behind long replication cycles).
        # Perf: anti-join for the (file, enabled node) pairs that lack a
        # replica row instead of loading every File id and passing them
        # back as an IN list each 10s cycle.
        _missing_file_pairs = db.session.query(File.id, StorageNode.id).join(
            StorageNode, StorageNode.id.in_(_enabled_node_ids)
        ).outerjoin(FileReplica, db.and_(
            FileReplica.file_id == File.id, FileReplica.node_id == StorageNode.id,
        )).filter(FileReplica.id.is_(None), self._replica_expected_clause(max_bytes)).all()
        if _missing_file_pairs:
            _pending_delete_file_ids = {
                r[0].replace('.enc', '') if r[0].endswith('.enc') else r[0]
                for r in db.session.query(PendingRemoteDelete.file_id)
                    .filter(PendingRemoteDelete.category == 'files').all()
            }
            _skip = {fid for fid, _nid in _missing_file_pairs} & _pending_delete_file_ids
            if _skip:
                print(f'[REPLICATION] Skipping replica-row reconciliation for {len(_skip)} file(s) '
                      f'with pending remote deletes (tombstone guard)')
            # AUDIT FIX H1: previously this performed a full backend
            # list_files('files') for EVERY enabled remote node on every
            # 10s replication cycle (S3 paginated list_objects_v2 / SSH
            # listdir) purely to compute `exists_on_node` — but BOTH the
            # exists and not-exists branches added an identical
            # status='pending' row, so the listing had zero effect on
            # behavior. The missing row is always created as 'pending' and
            # the replication/scrub loop then verifies size + checksum
            # before promoting it to 'synced'. Dropping the dead listing
            # removes constant, pointless remote API cost on every cycle.
            healed_files = set()
            healed_rows = 0
            for fid, nid in _missing_file_pairs:
                if fid in _skip:
                    continue
                db.session.add(FileReplica(file_id=fid, node_id=nid, status='pending'))
                healed_files.add(fid)
                healed_rows += 1
            if healed_rows:
                db.session.commit()
                print(f'[REPLICATION] Reconciled {healed_rows} missing file replica row(s) across {len(healed_files)} file(s)')

    def _heal_missing_thumbnail_replica_rows(self, _enabled_node_ids, max_bytes=None):
        checksum = case((ThumbnailReplica.thumb_type == 'e2e', File.thumbnail_e2e_checksum),
                        else_=File.thumbnail_checksum)
        self._resume_local_evictions(ThumbnailReplica, checksum, max_bytes)
        # Self-heal: create missing thumbnail replica rows for any enabled
        # node, not just files with zero thumbnail replica rows.
        # Anti-join on the thumbnail variant matching the file's CURRENT
        # encryption mode ('e2e' if is_e2e_encrypted else 'jpg').
        _missing_thumb_rows = db.session.query(File.id, File.is_e2e_encrypted, StorageNode.id).join(
            StorageNode, StorageNode.id.in_(_enabled_node_ids)
        ).outerjoin(ThumbnailReplica, db.and_(
            ThumbnailReplica.file_id == File.id,
            ThumbnailReplica.node_id == StorageNode.id,
            ThumbnailReplica.thumb_type == case((File.is_e2e_encrypted == True, 'e2e'), else_='jpg'),
        )).filter(
            File.has_thumbnail == True,
            ThumbnailReplica.id.is_(None),
            self._replica_expected_clause(max_bytes),
        ).all()
        if _missing_thumb_rows:
            _pending_delete_thumb_fids = {
                (r[0].rsplit('.', 1)[0] if '.' in r[0] else r[0])
                for r in db.session.query(PendingRemoteDelete.file_id)
                    .filter(PendingRemoteDelete.category == 'thumbnails').all()
            }
            _skip_t = {fid for fid, _e2e, _nid in _missing_thumb_rows} & _pending_delete_thumb_fids
            if _skip_t:
                print(f'[REPLICATION] Skipping thumbnail replica-row reconciliation for {len(_skip_t)} item(s) '
                      f'with pending remote deletes (tombstone guard)')
            # AUDIT FIX H1: dropped the per-cycle full backend
            # list_files('thumbnails') for every node — identical-branch
            # dead code like the file/note paths above. Missing rows are
            # created 'pending' and verified before promotion to 'synced'.
            healed_thumb_files = set()
            healed_thumb_rows = 0
            for fid, is_e2e, nid in _missing_thumb_rows:
                if fid in _skip_t:
                    continue
                thumb_type = 'e2e' if is_e2e else 'jpg'
                db.session.add(ThumbnailReplica(file_id=fid, thumb_type=thumb_type, node_id=nid, status='pending'))
                healed_thumb_files.add(fid)
                healed_thumb_rows += 1
            if healed_thumb_rows:
                db.session.commit()
                print(f'[REPLICATION] Reconciled {healed_thumb_rows} missing thumbnail replica row(s) across {len(healed_thumb_files)} file(s)')

    def _triage_error_replicas(self, cycle_local_backend, _healed_note_ids):
        # Bulk-mark replicas as 'missing' where source data doesn't exist on any node.
        # Use 5-minute cooldown and max retry count to prevent infinite retry loops.
        # AUDIT Tier 1: previously this issued 2-3 follow-up SELECTs per error
        # replica (filter_by(file_id, status='synced').first() etc.). With 1000
        # error replicas that was ~3000 round-trips every 10 seconds. We now
        # bulk-prefetch the (file_id|note_id) of any sibling row with
        # status='synced' into a Python set once per category, then look up
        # in O(1).
        _error_cooldown = timedelta(minutes=5)
        _MAX_ERROR_RETRIES = self.MAX_ERROR_RETRIES
        # AUDIT FIX (naive/aware datetime mix could stall ALL replication):
        # this used to be `datetime.now(timezone.utc).replace(tzinfo=None)`.
        # The intent was to match the NAIVE datetimes MariaDB/SQLite hand back
        # on read, but earlier statements in this same phase assign AWARE
        # values to LIVE ORM objects — reconcile_note_to_local(...,
        # verified_at=datetime.now(timezone.utc)) and
        # _mark_replica_verification_error(). Every db.session.commit() that
        # would expire those objects back to naive DB values is CONDITIONAL,
        # so when none of them fired, `_now - r.verified_at` evaluated
        # naive-minus-aware and raised TypeError. That propagated to the
        # cycle-wide handler, which only printed 'Cycle failed' and rolled
        # back — replication then did NOTHING every 10s until the state
        # happened to clear. Per AGENTS.md we now use AWARE UTC everywhere and
        # normalise whatever the DB returns via _utc_aware() at each
        # comparison, so the two can never be mixed again.
        _now = datetime.now(timezone.utc)
        # Exhausted (parked) replicas stay 'error' until an admin reset or a
        # node revive; they are counted here and kept OUT of the triage
        # listings below so a large parked backlog is not re-loaded (plus a
        # full local directory listing) on every 10s cycle.
        exhausted_counts = {
            label: model.query.filter(
                model.status == 'error', model.error_count >= _MAX_ERROR_RETRIES,
            ).count()
            for model, label in ((FileReplica, 'file'), (NoteReplica, 'note'), (ThumbnailReplica, 'thumbnail'))
        }
        missing_marked = self._triage_error_file_replicas(cycle_local_backend, _now, _error_cooldown)
        self._triage_error_note_replicas(cycle_local_backend, _now, _error_cooldown, _healed_note_ids)
        thumb_missing_marked, thumb_flag_cleared = self._triage_error_thumbnail_replicas(
            cycle_local_backend, _now, _error_cooldown)
        db.session.commit()
        if missing_marked > 0:
            print(f'[REPLICATION] Marked {missing_marked} file replicas as missing (source data gone)')
        if thumb_missing_marked > 0:
            print(f'[REPLICATION] Marked {thumb_missing_marked} thumbnail replicas as missing (source data gone)')
        if thumb_flag_cleared > 0:
            print(f'[REPLICATION] Cleared has_thumbnail flag on {thumb_flag_cleared} file(s) with no thumbnail source on any node')
        # Printed on change only: the same totals every 10s cycle buried the log.
        if any(exhausted_counts.values()) and exhausted_counts != getattr(self, '_last_exhausted_counts', None):
            print(f'[REPLICATION] {exhausted_counts["file"]} file, {exhausted_counts["note"]} note and '
                  f'{exhausted_counts["thumbnail"]} thumbnail replicas exceeded max retries ({_MAX_ERROR_RETRIES}) '
                  f'— parked; retried automatically every {self.EXHAUSTED_REPLICA_REVIVE_INTERVAL} '
                  f'while their node is healthy')
        self._last_exhausted_counts = exhausted_counts

    def _missing_retry_due(self, model, _now):
        """'missing' rows past MISSING_REPLICA_RETRY_COOLDOWN, re-checked by triage."""
        return db.and_(model.status == 'missing', db.or_(
            model.verified_at.is_(None),
            model.verified_at < _now - self.MISSING_REPLICA_RETRY_COOLDOWN,
        ))

    def _local_copy_counts_as_source(self, r, local_node_id):
        """A local row cannot be its own source when it is parked 'missing'
        (cleanup revives those from disk) or the integrity scrub condemned the
        local copy: requeuing it because the file exists made the suspect bytes
        the replication source again."""
        if local_node_id is None or r.node_id != local_node_id:
            return True
        return not (r.status == 'missing' or (r.last_error or '').startswith(self.SCRUB_VERDICT_MARK))

    @staticmethod
    def _triage_missing_refused(kind, to_missing, rows):
        # Same guard as cleanup's reverse-orphan check: most rows losing every
        # source in one pass means the volume is suspect, not the data.
        return _reverse_orphan_check_refused(
            f'{kind} replica', len(to_missing), sum(1 for r in rows if r.status == 'error'))

    def _retry_missing_files_unlocked(self):
        """Rediscover restored remote sources without downloading or trusting size alone."""
        now = datetime.now(timezone.utc)
        backends, local, local_id, epoch = self._backend_state_snapshot()
        _, preset = self._get_replication_preset()
        due = db.session.query(
            FileReplica.id, FileReplica.node_id, FileReplica.file_id, FileReplica.verified_at,
            StorageNode.config_json, File.content_version, File.disk_size, File.payload_checksum,
        ).join(StorageNode, StorageNode.id == FileReplica.node_id).join(File, File.id == FileReplica.file_id).filter(
            self._missing_retry_due(FileReplica, now), StorageNode.node_type != 'local',
            StorageNode.id.in_(list(backends)), StorageNode.is_enabled == True,
            StorageNode.status.notin_(('offline', 'error', 'draining')),
            File.disk_size.isnot(None), File.payload_checksum.isnot(None),
            ~File.id.in_(db.session.query(FileReplica.file_id).filter(
                FileReplica.status == 'synced', FileReplica.node_id.in_(list(backends)))),
            ~db.session.query(PendingRemoteDelete.id).filter(
                PendingRemoteDelete.category == 'files', db.or_(PendingRemoteDelete.file_id == File.id,
                                                               PendingRemoteDelete.file_id == File.id + '.enc')).exists(),
        ).order_by(FileReplica.verified_at, FileReplica.id).limit(min(preset['batch'], 10)).all()
        db.session.rollback()
        for target in due:
            disk_id = f'{target.file_id}.enc'
            backend = backends[target.node_id]
            if target.node_id == local_id or self._is_inflight_write('files', disk_id, target.node_id):
                continue
            if local and local.exists('files', disk_id):
                continue  # standard triage can already retry from local disk
            verified = False
            try:
                info = self._remote_stat(backend, 'files', disk_id, want_checksum=True)
                if info['exists'] and info['size'] == target.disk_size:
                    digest = info['checksum'] if isinstance(backend, _S3Backend) else self._remote_checksum_hex(
                        backend, 'files', disk_id)
                    verified = bool(digest and len(digest) == 64 and digest == target.payload_checksum)
            except Exception as e:
                print(f'[REPLICATION] File probe unavailable for {disk_id}: {type(e).__name__}')
            lock = _acquire_file_rewrite_lock(target.file_id)
            try:
                if self._read_backends_version() != epoch or self._backend_state_snapshot()[3] != epoch:
                    return
                node = db.session.get(StorageNode, target.node_id, populate_existing=True, with_for_update=True)
                if (not node or not node.is_enabled or node.status in ('offline', 'error', 'draining')
                        or node.config_json != target.config_json
                        or getattr(backend, '_node_generation', None) not in (None, self._node_generation(node))):
                    continue
                if PendingRemoteDelete.query.filter(
                    PendingRemoteDelete.category == 'files',
                    PendingRemoteDelete.file_id.in_((target.file_id, disk_id)),
                ).with_for_update().first():
                    continue
                row = FileReplica.query.filter_by(
                    id=target.id, file_id=target.file_id, node_id=target.node_id,
                    status='missing', verified_at=target.verified_at,
                ).with_for_update().first()
                if not row or self._replication_generation('files', target.file_id) != (
                        target.payload_checksum, target.content_version, target.disk_size):
                    continue
                row.verified_at = now
                if verified:
                    row.status, row.checksum_verified = 'synced', True
                    row.checksum, row.size_bytes = target.payload_checksum, target.disk_size
                    row.error_count, row.last_error = 0, None
                db.session.commit()
            finally:
                db.session.rollback()
                _release_file_rewrite_lock(lock)

    def _triage_error_file_replicas(self, cycle_local_backend, _now, _error_cooldown):
        """Retryable error file replicas (and missing ones past their cooldown) go
        back to pending when a source exists, else to missing.
        Returns how many were marked missing."""
        _MAX_ERROR_RETRIES = self.MAX_ERROR_RETRIES
        missing_marked = 0
        error_file_replicas = FileReplica.query.filter(db.or_(
            db.and_(
                FileReplica.status == 'error',
                db.func.coalesce(FileReplica.error_count, 0) < _MAX_ERROR_RETRIES,
            ),
            self._missing_retry_due(FileReplica, _now),
        )).all()
        if error_file_replicas:
            _error_file_ids = {r.file_id for r in error_file_replicas}
            # Bulk-prefetch: which of these file_ids have ANY status='synced'
            # sibling row anywhere? Single SELECT replaces N first()s.
            _synced_file_ids = {
                fid for (fid,) in db.session.query(FileReplica.file_id).filter(
                    FileReplica.file_id.in_(_error_file_ids),
                    FileReplica.status == 'synced',
                ).distinct().all()
            }
            # Bulk local-backend presence check: list the local files dir once
            # into a set, then check membership in O(1) instead of one
            # os.path.exists per replica.
            _local_files_set = set()
            if cycle_local_backend:
                try:
                    _local_files_set = set(cycle_local_backend.list_files('files') or [])
                except Exception as e:
                    # An unknown local listing is not an empty one: skip
                    # triage this pass rather than mark replicas missing.
                    print(f'[REPLICATION] [ERROR] Local files listing failed; skipping error-replica triage this pass: {e}')
                    return missing_marked
            _local_node_id = self._backend_state_snapshot()[2]
            to_missing = []
            for r in error_file_replicas:
                filename = f'{r.file_id}.enc'
                has_source = (
                    (filename in _local_files_set and self._local_copy_counts_as_source(r, _local_node_id))
                    or r.file_id in _synced_file_ids
                )
                if has_source:
                    if r.status == 'error' and r.verified_at and (_now - _utc_aware(r.verified_at)) < _error_cooldown:
                        continue
                    r.status = 'pending'
                    r.verified_at = _now
                    # AUDIT FIX F3: do not increment here — rescheduling a
                    # retry is not a failed attempt. The increment happens
                    # once in _update_replica_status if the transfer fails.
                    # Cooldown spacing is enforced via verified_at above.
                elif r.status == 'missing':
                    continue  # only the bounded probe starts a new cooldown
                elif filename in _local_files_set:
                    continue  # condemned local copy, no other source: stays 'error'
                else:
                    to_missing.append(r)
            if self._triage_missing_refused('file', to_missing, error_file_replicas):
                return missing_marked
            for r in to_missing:
                r.status = 'missing'
                r.verified_at = _now
                missing_marked += 1
        return missing_marked

    def _triage_error_note_replicas(self, cycle_local_backend, _now, _error_cooldown, _healed_note_ids):
        """Handle errors only. Missing notes get a bounded live probe before triage."""
        error_note_replicas = NoteReplica.query.filter(
            NoteReplica.status == 'error',
            db.func.coalesce(NoteReplica.error_count, 0) < self.MAX_ERROR_RETRIES,
        ).all()
        if error_note_replicas:
            _error_note_ids = {r.note_id for r in error_note_replicas}
            # Bulk-prefetch note versions, synced sibling versions, and local
            # presence in one pass each. Replaces per-replica first() calls.
            _note_versions = {
                nid: int(ver or 1)
                for nid, ver in db.session.query(Note.id, Note.content_version).filter(
                    Note.id.in_(_error_note_ids)
                ).all()
            }
            _synced_note_versions = {}  # note_id -> set of synced_version values
            for nid, sv in db.session.query(NoteReplica.note_id, NoteReplica.synced_version).filter(
                NoteReplica.note_id.in_(_error_note_ids),
                NoteReplica.status == 'synced',
            ).all():
                _synced_note_versions.setdefault(nid, set()).add(sv)
            _local_notes_set = set()
            if cycle_local_backend:
                try:
                    _local_notes_set = set(cycle_local_backend.list_files('notes') or [])
                except Exception as e:
                    print(f'[REPLICATION] [ERROR] Local notes listing failed; skipping error-replica triage this pass: {e}')
                    return
            _local_node_id = self._backend_state_snapshot()[2]
            to_missing = []
            for r in error_note_replicas:
                # Self-heal (reconcile_note_to_local) already ran, unlocked,
                # in _reconcile_notes_unlocked() for replicas past cooldown.
                if r.note_id in _healed_note_ids:
                    continue
                if r.status == 'error' and r.verified_at and (_now - _utc_aware(r.verified_at)) < _error_cooldown:
                    continue
                has_source = r.note_id in _local_notes_set and self._local_copy_counts_as_source(r, _local_node_id)
                if not has_source:
                    note_version = _note_versions.get(r.note_id, 1)
                    has_source = note_version in _synced_note_versions.get(r.note_id, set())
                if has_source:
                    r.status = 'pending'
                    r.verified_at = _now
                    # AUDIT FIX F3: no increment on reschedule (see file triage).
                elif r.note_id in _local_notes_set:
                    continue  # condemned local copy, no other source: stays 'error'
                else:
                    to_missing.append(r)
            if self._triage_missing_refused('note', to_missing, error_note_replicas):
                return
            for r in to_missing:
                r.status = 'missing'
                r.verified_at = _now

    def _triage_error_thumbnail_replicas(self, cycle_local_backend, _now, _error_cooldown):
        """Retryable error thumbnail replicas (and missing ones past their
        cooldown) go back to pending when a source exists, else to missing.
        Returns (marked missing, has_thumbnail flags cleared)."""
        _MAX_ERROR_RETRIES = self.MAX_ERROR_RETRIES
        thumb_missing_marked = 0
        thumb_flag_cleared = 0
        error_thumb_replicas = ThumbnailReplica.query.filter(db.or_(
            db.and_(
                ThumbnailReplica.status == 'error',
                db.func.coalesce(ThumbnailReplica.error_count, 0) < _MAX_ERROR_RETRIES,
            ),
            self._missing_retry_due(ThumbnailReplica, _now),
        )).all()
        if error_thumb_replicas:
            # Bulk-prefetch: which (file_id, thumb_type) pairs have a
            # status='synced' sibling? Use a set of tuples.
            _error_thumb_ids = {r.file_id for r in error_thumb_replicas}
            _synced_thumb_pairs = {
                (fid, ttype)
                for fid, ttype in db.session.query(
                    ThumbnailReplica.file_id, ThumbnailReplica.thumb_type
                ).filter(
                    ThumbnailReplica.file_id.in_(_error_thumb_ids),
                    ThumbnailReplica.status == 'synced',
                ).distinct().all()
            }
            _local_thumbs_set = set()
            if cycle_local_backend:
                try:
                    _local_thumbs_set = set(cycle_local_backend.list_files('thumbnails') or [])
                except Exception as e:
                    print(f'[REPLICATION] [ERROR] Local thumbnails listing failed; skipping error-replica triage this pass: {e}')
                    return thumb_missing_marked, thumb_flag_cleared
            # Bulk-load File rows we may need to clear has_thumbnail on
            _thumb_files = {
                f.id: f for f in File.query.filter(File.id.in_(_error_thumb_ids)).all()
            }
            _local_node_id = self._backend_state_snapshot()[2]
            to_missing = []
            for r in error_thumb_replicas:
                thumb_disk_id = f'{r.file_id}.{"e2e" if r.thumb_type == "e2e" else "jpg"}'
                has_source = (
                    (thumb_disk_id in _local_thumbs_set and self._local_copy_counts_as_source(r, _local_node_id))
                    or (r.file_id, r.thumb_type) in _synced_thumb_pairs
                )
                if has_source:
                    if r.status == 'error' and r.verified_at and (_now - _utc_aware(r.verified_at)) < _error_cooldown:
                        continue
                    r.status = 'pending'
                    r.verified_at = _now
                    # AUDIT FIX F3: no increment on reschedule (see file triage).
                elif r.status == 'missing':
                    r.verified_at = _now
                elif thumb_disk_id in _local_thumbs_set:
                    continue  # condemned local copy, no other source: stays 'error'
                else:
                    to_missing.append(r)
            if self._triage_missing_refused('thumbnail', to_missing, error_thumb_replicas):
                return thumb_missing_marked, thumb_flag_cleared
            for r in to_missing:
                r.status = 'missing'
                r.verified_at = _now
                thumb_missing_marked += 1
                _thumb_file = _thumb_files.get(r.file_id)
                # AUDIT FIX (stale thumb_type row could destroy an
                # un-regenerable E2E thumbnail): only the thumb_type that
                # matches the file's CURRENT encryption mode describes its
                # live thumbnail. After a Fernet->E2E conversion the
                # leftover '.jpg' rows are stale by construction and their
                # (correct) "no source" verdict must NOT be allowed to
                # clear has_thumbnail — doing so declared the healthy
                # '.e2e' thumbnail nonexistent and got its replica rows
                # swept, permanently losing a thumbnail the server cannot
                # regenerate. A stale-type row now only marks ITSELF
                # missing and is reported for cleanup.
                _current_ttype = 'e2e' if (_thumb_file and _thumb_file.is_e2e_encrypted) else 'jpg'
                if _thumb_file and r.thumb_type != _current_ttype:
                    print(f'[REPLICATION] [WARNING] Stale {r.thumb_type} thumbnail replica for file '
                          f'{r.file_id} (current thumbnail type is {_current_ttype}) has no source; '
                          f'marking only this row missing and leaving has_thumbnail untouched')
                elif _thumb_file and _thumb_file.has_thumbnail:
                    _thumb_file.has_thumbnail = False
                    thumb_flag_cleared += 1
        return thumb_missing_marked, thumb_flag_cleared

    def _warn_excluded_nodes(self, enabled_nodes, _active_node_ids):
        import time as _time
        _excluded_nodes = [n for n in enabled_nodes if n.id not in _active_node_ids]
        if _excluded_nodes:
            self._audit_single_copy_payloads()
            _excluded_key = tuple(sorted((n.id, n.status) for n in _excluded_nodes))
            _last_excluded = getattr(self, '_excluded_nodes_warned', None)
            if (_last_excluded is None or _last_excluded[0] != _excluded_key
                    or _time.monotonic() - _last_excluded[1] >= self.SINGLE_COPY_AUDIT_INTERVAL_SECONDS):
                self._excluded_nodes_warned = (_excluded_key, _time.monotonic())
                print(f'[WARNING] [REPLICATION] {len(_excluded_nodes)} enabled node(s) are excluded from '
                      f'this cycle and are receiving NO new data: '
                      + ', '.join(f'{n.name} (status={n.status})' for n in _excluded_nodes))

    def _gather_replication_work(self, _active_node_ids, _batch_size):
        """Pending replicas (files, notes, thumbnails) for this batch, skipping in-flight targets.
        Returns (work_items, thread_args)."""
        _work_items = []    # list of (replica_obj, category, item_id, disk_id) — ORM objects for pre-marking only
        _thread_args = []   # list of (replica_id, category, item_id, disk_id, node_id, expected_version, expected_checksum)
        # Targets still owned by an in-flight (possibly detached) worker are
        # excluded in SQL, BEFORE the LIMIT, so they cannot fill the batch
        # and starve everything behind them; ORDER BY id keeps it stable.
        with self._inflight_lock:
            _inflight_keys = list(self._inflight_writes)

        def _not_inflight(category, cols, key_of):
            keys = [key_of(disk_id) + (node_id,)
                    for cat, disk_id, node_id in _inflight_keys if cat == category]
            if not keys:
                return db.true()
            return db.not_(db.or_(*[
                db.and_(*[col == value for col, value in zip(cols, key)]) for key in keys
            ]))

        # Gather file replicas
        pending_files = FileReplica.query.filter(
            FileReplica.status == 'pending',
            FileReplica.node_id.in_(_active_node_ids),
            _not_inflight('files', (FileReplica.file_id, FileReplica.node_id),
                          lambda d: (d[:-4] if d.endswith('.enc') else d,)),
        ).order_by(FileReplica.id).limit(_batch_size).all()
        for r in pending_files:
            # AUDIT FIX (in-flight write guard): skip a target a detached
            # worker from a prior cycle is still writing — it stays pending
            # and is retried once that worker drains, so we never start a
            # second concurrent write to the same remote object.
            if self._is_inflight_write('files', f'{r.file_id}.enc', r.node_id):
                continue
            _work_items.append((r, 'files', r.file_id, f'{r.file_id}.enc'))
            _thread_args.append((r.id, 'files', r.file_id, f'{r.file_id}.enc', r.node_id, None, None))

        # Gather note replicas
        pending_notes = NoteReplica.query.filter(
            NoteReplica.status == 'pending',
            NoteReplica.node_id.in_(_active_node_ids),
            _not_inflight('notes', (NoteReplica.note_id, NoteReplica.node_id), lambda d: (d,)),
        ).order_by(NoteReplica.id).limit(_batch_size).all()
        for r in pending_notes:
            note_obj = db.session.get(Note, r.note_id)
            if not note_obj:
                continue
            # In-flight write guard: skip targets still owned by a worker.
            if self._is_inflight_write('notes', r.note_id, r.node_id):
                continue
            current_version = int(note_obj.content_version or 1)
            if (r.target_version or 0) != current_version:
                r.target_version = current_version
            _work_items.append((r, 'notes', r.note_id, r.note_id))
            _thread_args.append((r.id, 'notes', r.note_id, r.note_id, r.node_id, current_version, note_obj.content_checksum))

        # Gather thumbnail replicas
        pending_thumbs = ThumbnailReplica.query.filter(
            ThumbnailReplica.status == 'pending',
            ThumbnailReplica.node_id.in_(_active_node_ids),
            _not_inflight('thumbnails',
                          (ThumbnailReplica.file_id, ThumbnailReplica.thumb_type, ThumbnailReplica.node_id),
                          lambda d: (d.rsplit('.', 1)[0], 'e2e' if d.endswith('.e2e') else 'jpg')),
        ).order_by(ThumbnailReplica.id).limit(_batch_size).all()
        for r in pending_thumbs:
            ext = '.e2e' if r.thumb_type == 'e2e' else '.jpg'
            thumb_disk_id = f'{r.file_id}{ext}'
            # In-flight write guard: skip targets still owned by a worker.
            if self._is_inflight_write('thumbnails', thumb_disk_id, r.node_id):
                continue
            _work_items.append((r, 'thumbnails', thumb_disk_id, thumb_disk_id))
            _thread_args.append((r.id, 'thumbnails', thumb_disk_id, thumb_disk_id, r.node_id, None, None))
        return _work_items, _thread_args

    def _replicate_work_item(self, thread_tuple, _source_mode, _primary_id, _verify_checksum, _use_threads):
        """Worker function for thread pool. Accepts and returns only plain data
        (no ORM objects) to avoid cross-thread session contamination.
        Returns (replica_id, category, result_dict)."""
        with self._app.app_context():
            replica_id, category, item_id, disk_id, node_id, expected_version, expected_checksum = thread_tuple
            # AUDIT FIX (in-flight write guard): only ONE worker may write
            # a given (category, disk_id, node_id) target at a time. If
            # another (possibly detached/timed-out) worker still owns this
            # target, defer — the row is requeued to pending and a later
            # cycle retries once the stale worker drains. This is what
            # prevents a stale transfer (left running by a cycle-timeout
            # pool.shutdown(wait=False)) from finishing last and
            # overwriting newer remote data outside DB awareness.
            if not self._try_acquire_inflight_write(category, disk_id, node_id):
                return (replica_id, category, {'status': 'deferred', 'node_id': node_id})
            try:
                # The reservation started a fresh transaction. Pin the checked
                # snapshot through the put, including a same-id config change.
                state = self._backend_state_snapshot()
                backend = state[0].get(node_id)
                node = db.session.get(StorageNode, node_id)
                if not backend or not node or state[3] != self._read_backends_version():
                    return replica_id, category, {'status': 'deferred', 'node_id': node_id}
                generation = self._node_generation(node)
                if getattr(backend, '_node_generation', generation) != generation:
                    return replica_id, category, {'status': 'deferred', 'node_id': node_id}
                # item_id for _replicate_single_item: file_id for files, note_id for notes, disk_id for thumbnails
                if category in ('files', 'notes'):
                    repl_item_id = item_id
                else:
                    repl_item_id = disk_id  # thumbnails pass disk_id (e.g. "uuid.jpg")
                res = self._replicate_single_item(
                    replica_id, category, repl_item_id, node_id,
                    _source_mode, _primary_id, _verify_checksum, use_threads=_use_threads,
                    expected_version=expected_version, expected_checksum=expected_checksum, backend_state=state,
                )
                res['backend_generation'] = (state[3], generation)
            finally:
                self._release_inflight_write(category, disk_id, node_id)
            return (replica_id, category, res)

    def _apply_replication_result(self, replica_id, category, res, cycle_local_backend, _succeeded_targets):
        """Update replica status in the main thread by re-querying from DB.
        Returns True if a target node accepted a write (for online promotion)."""
        model = self._REPLICA_MODELS[category]
        if 'backend_generation' in res:
            # Serialize even late results with admin moves until the replica
            # commit. A stale put cannot vouch for the new destination.
            db.session.rollback()
            node = db.session.get(StorageNode, res['node_id'], with_for_update=True)
            if (not node or not node.is_enabled or node.status == 'draining' or
                    res['backend_generation'] != (self._read_backends_version(), self._node_generation(node))):
                res = {'status': 'deferred', 'node_id': res['node_id']}
        replica = db.session.get(model, replica_id)
        if not replica or ('node_id' in res and replica.node_id != res['node_id']):
            db.session.rollback()
            return False
        if res.get('status') == 'deferred':
            # AUDIT FIX (in-flight write guard): another worker still owns
            # this target. Requeue to pending WITHOUT counting an error,
            # conditional on the row still being 'syncing' so we never
            # clobber a concurrent re-upload/reset.
            if replica.status == 'syncing':
                db.session.query(model).filter(
                    model.id == replica_id,
                    model.status == 'syncing',
                ).update({model.status: 'pending'}, synchronize_session=False)
            db.session.commit()
            return False
        if category == 'notes':
            note_result = self._apply_note_replication_result(
                replica, replica_id, category, res, cycle_local_backend, _succeeded_targets)
            if note_result is not None:
                return note_result
        if res['status'] == 'ok':
            return self._apply_synced_payload_result(model, replica, replica_id, category, res, _succeeded_targets)
        elif res['status'] == 'stale':
            # AUDIT FIX (5th audit): the local file/thumbnail payload changed
            # mid-cycle (its checksum no longer matches the value captured when
            # the work item was gathered). This is NOT a backend failure — the
            # new content will be re-replicated — so requeue to 'pending' WITHOUT
            # incrementing error_count (mirrors the notes branch). Previously
            # file/thumbnail 'stale' results fell through to the generic error
            # branch and burned the MAX_ERROR_RETRIES budget on hot files,
            # eventually stalling replication until a manual reset.
            # Files also reset when no longer syncing: a detached timed-out
            # put can finish after a rewrite already marked the row synced.
            stale_filter = [model.id == replica_id]
            if category != 'files':
                stale_filter.append(model.status == 'syncing')
            rows = db.session.query(model).filter(*stale_filter).update({
                model.status: 'pending',
                model.verified_at: None,
                model.checksum: None,
                model.checksum_verified: None,
                model.last_error: None,
            }, synchronize_session=False)
            if rows and hasattr(model, 'size_bytes'):
                db.session.query(model).filter(model.id == replica_id).update(
                    {model.size_bytes: None}, synchronize_session=False)
            db.session.commit()
            return False
        elif res['status'] == 'missing':
            # For thumbnails: if the file no longer exists or has no thumbnail,
            # delete the orphan replica row instead of endlessly retrying
            if category == 'thumbnails' and hasattr(replica, 'file_id'):
                if self._resolve_missing_thumbnail_source(replica):
                    return False
            self._mark_syncing_replica_missing(model, replica_id, category, res)
            return False
        elif res['status'] == 'deleted':
            db.session.delete(replica)
            db.session.commit()
            return False
        elif res['status'] == 'ineligible':
            # Local-only by policy: stop tracking it on this node. Conditional like
            # the others, so a rewrite that made the file eligible again wins.
            db.session.query(model).filter(
                model.id == replica_id, model.status == 'syncing',
            ).delete(synchronize_session=False)
            db.session.commit()
            return False
        else:
            # Conditional like ok/stale/deferred: a rewrite that already reset
            # the row to 'pending' must not be clobbered by this result.
            rows = db.session.query(model).filter(
                model.id == replica_id,
                model.status == 'syncing',
            ).update({
                model.status: 'error',
                model.error_count: db.func.coalesce(model.error_count, 0) + 1,
                model.last_error: (res.get('error') or f'REPLICATION FAILED FOR {category}/{replica_id}')[:500],
            }, synchronize_session=False)
            db.session.commit()
            if not rows:
                return False
            # AUDIT FIX (silent permanent park): crossing MAX_ERROR_RETRIES
            # means the triage loop will skip this replica FOREVER, so the
            # payload stops being mirrored to this node with no further
            # notice. Emit an explicit prefixed [ERROR] at the moment of
            # the transition so the external log monitor can alert on it —
            # "do not silently give up".
            if replica.error_count == self.MAX_ERROR_RETRIES:
                print(f'[ERROR] [REPLICATION] {category}/{replica_id} on '
                      f'{self._node_name(replica.node_id)} has now failed '
                      f'{replica.error_count} times and is PARKED — it is not mirrored to that node '
                      f'until a retry succeeds (automatic every {self.EXHAUSTED_REPLICA_REVIVE_INTERVAL} '
                      f'while the node is healthy, or storage retry-errors). Last error: '
                      f'{replica.last_error}')
            return False

    def _apply_note_replication_result(self, replica, replica_id, category, res, cycle_local_backend, _succeeded_targets):
        """Note branch of _apply_replication_result. None means the status is handled by the generic branch."""
        note_obj = db.session.get(Note, replica.note_id)
        note_version = int(note_obj.content_version or 1) if note_obj else None
        note_checksum = note_obj.content_checksum if note_obj else None
        expected_version = int(res.get('expected_version') or replica.target_version or 0)
        if res['status'] == 'ok':
            if not note_obj:
                db.session.delete(replica)
                db.session.commit()
                return False
            if note_version != expected_version or (replica.target_version or 0) != note_version:
                replica.status = 'pending'
                replica.target_version = note_version
                replica.verified_at = None
                replica.last_error = None
                db.session.commit()
                return False
            if note_checksum and res.get('checksum') and res['checksum'] != note_checksum:
                replica.status = 'pending'
                replica.target_version = note_version
                replica.verified_at = None
                replica.last_error = None
                db.session.commit()
                return False
            replica.status = 'synced'
            replica.synced_version = note_version
            replica.target_version = note_version
            replica.error_count = 0
            replica.last_error = None
            # Only a write the target confirmed counts as verified: a size-only
            # write keeps verified_at NULL so the integrity scrub, which always
            # takes never-verified rows, audits it on its next pass.
            replica.verified_at = datetime.now(timezone.utc) if res.get('checksum_verified') else None
            # AUDIT FIX (size-only replicas excluded from failover):
            # persist the checksum of the bytes we wrote AND, in a
            # dedicated column, whether the target actually confirmed
            # them. Previously an unconfirmed write stored NULL here,
            # which removed the replica from the read-failover query
            # entirely. The trust level now lives in checksum_verified;
            # destructive paths honour it, reads re-hash before serving.
            replica.checksum = res.get('checksum')
            replica.checksum_verified = bool(res.get('checksum_verified'))
            db.session.commit()
            _succeeded_targets.add(replica.node_id)
            return True
        if res['status'] == 'stale':
            if not note_obj:
                db.session.delete(replica)
                db.session.commit()
                return False
            replica.status = 'pending'
            replica.target_version = note_version
            replica.verified_at = None
            replica.error_count = 0
            replica.last_error = None
            db.session.commit()
            return False
        if res['status'] == 'missing':
            if note_obj and cycle_local_backend and cycle_local_backend.exists('notes', replica.note_id):
                replica.status = 'pending'
                replica.target_version = note_version
                replica.verified_at = None
                replica.error_count = 0
                replica.last_error = None
                db.session.commit()
                return False
            self._mark_syncing_replica_missing(NoteReplica, replica_id, category, res)
            return False
        return None

    def _mark_syncing_replica_missing(self, model, replica_id, category, res):
        # Conditional on 'syncing' (see the error branch); verified_at starts
        # the MISSING_REPLICA_RETRY_COOLDOWN after which triage re-checks it.
        db.session.query(model).filter(
            model.id == replica_id,
            model.status == 'syncing',
        ).update({
            model.status: 'missing',
            model.verified_at: datetime.now(timezone.utc),
            model.last_error: (res.get('error') or f'MISSING SOURCE FOR {category}/{replica_id}')[:500],
        }, synchronize_session=False)
        db.session.commit()

    def _apply_synced_payload_result(self, model, replica, replica_id, category, res, _succeeded_targets):
        """A file/thumbnail transfer reported ok: verify it still matches, then flip syncing -> synced."""
        # AUDIT FIX H4: cross-worker race protection. The note
        # branch above re-checks version/checksum before committing
        # 'synced'; mirror that for files/thumbnails so a concurrent
        # overwrite that happened mid-replication is not silently
        # blessed with the stale-payload checksum.
        #
        # Use a conditional UPDATE that only fires when the row is
        # still in 'syncing' state, so a parallel HTTP request that
        # has already reset the row back to 'pending' (re-upload,
        # rename, etc) wins.
        res_checksum = res.get('checksum')
        res_size = res.get('size_bytes')
        expected_size = None
        expected_checksum_now = None
        if category == 'files':
            try:
                _f = db.session.get(File, replica.file_id)
                if _f and _f.disk_size is not None:
                    expected_size = int(_f.disk_size)
                if _f and _f.payload_checksum:
                    expected_checksum_now = _f.payload_checksum
            except Exception:
                pass
        elif category == 'thumbnails':
            try:
                expected_size = self._thumbnail_size_bytes(
                    replica.file_id, getattr(replica, 'thumb_type', 'jpg')
                )
            except Exception:
                expected_size = None
        # Hard mismatch on expected size means the local payload
        # changed under us — requeue and let the next cycle re-upload.
        size_mismatch = (
            res_size is not None and expected_size is not None
            and int(res_size) != int(expected_size)
        )
        checksum_mismatch = (
            res_checksum and expected_checksum_now
            and res_checksum != expected_checksum_now
        )
        if size_mismatch or checksum_mismatch:
            replica.status = 'pending'
            replica.verified_at = None
            replica.last_error = (
                f'STALE UPLOAD RESULT (size/checksum drift): '
                f'res_size={res_size} expected_size={expected_size}'
            )[:500]
            db.session.commit()
            print(f'[REPLICATION] Detected stale upload result for {category}/{replica_id} — requeuing')
            return False
        # Conditional UPDATE: only flip syncing->synced; if a
        # concurrent writer already moved us to pending/error, do
        # NOT clobber that state.
        now_ts = datetime.now(timezone.utc)
        update_values = {
            model.status: 'synced',
            model.error_count: 0,
            model.last_error: None,
            # Size-only writes stay never-verified (NULL) so the scrub audits
            # them promptly instead of waiting out its re-verify interval.
            model.verified_at: now_ts if res.get('checksum_verified') else None,
            # AUDIT FIX (5th audit, backend honesty persisted): record the
            # checksum of the payload written by THIS transfer, replacing
            # any prior (now stale) value.
            # AUDIT FIX (size-only replicas excluded from failover): the
            # trust level is carried by checksum_verified, NOT by nulling
            # the checksum — a size-only-accepted replica stays a legal
            # read-failover source (verified on read) while remaining
            # excluded from destructive redundancy decisions.
            model.checksum: res_checksum,
            model.checksum_verified: bool(res.get('checksum_verified')),
        }
        if hasattr(model, 'size_bytes') and res_size is not None:
            update_values[model.size_bytes] = res_size
        rows = db.session.query(model).filter(
            model.id == replica_id,
            model.status == 'syncing',
        ).update(update_values, synchronize_session=False)
        db.session.commit()
        if rows == 0:
            # Another worker raced ahead. Leave their state intact.
            print(f'[REPLICATION] Replica {category}/{replica_id} no longer in syncing state — '
                  f'leaving concurrent update intact')
            return False
        _succeeded_targets.add(replica.node_id)
        return True

    def _resolve_missing_thumbnail_source(self, replica):
        """Missing thumbnail source. Returns True when the orphan replica row was deleted."""
        file_obj = File.query.filter_by(id=replica.file_id).first()
        if not file_obj or not file_obj.has_thumbnail:
            db.session.delete(replica)
            db.session.commit()
            return True
        # Self-heal: source missing from this node and no cross-node source was found.
        # Check if ALL replicas for this thumbnail are now missing/absent —
        # if so, clear the file's has_thumbnail flag so orphan rows get cleaned up.
        _replica_ttype = getattr(replica, 'thumb_type', 'jpg')
        _any_synced_or_pending = ThumbnailReplica.query.filter(
            ThumbnailReplica.file_id == replica.file_id,
            ThumbnailReplica.thumb_type == _replica_ttype,
            ThumbnailReplica.status.in_(['synced', 'pending', 'syncing']),
            ThumbnailReplica.id != replica.id
        ).first()
        # AUDIT FIX (stale thumb_type row could destroy an
        # un-regenerable E2E thumbnail): a missing '.jpg' left
        # behind by a Fernet->E2E conversion says nothing about
        # the live '.e2e' thumbnail, so it must never clear
        # has_thumbnail (which would then get every '.e2e'
        # replica row swept). Only the thumb_type matching the
        # file's current encryption mode may clear the flag.
        _current_ttype = 'e2e' if file_obj.is_e2e_encrypted else 'jpg'
        if not _any_synced_or_pending and _replica_ttype != _current_ttype:
            print(f'[REPLICATION] [WARNING] Stale {_replica_ttype} thumbnail for file '
                  f'{replica.file_id} has no source (current type is {_current_ttype}); '
                  f'leaving has_thumbnail untouched')
        elif not _any_synced_or_pending:
            file_obj.has_thumbnail = False
            db.session.commit()
            print(f'[REPLICATION] Cleared has_thumbnail for file {replica.file_id} — no thumbnail source on any node')
        return False

    def _replicate_in_pool(self, _thread_args, _do_replicate, _update_replica_status, _cycle_start, _item_delay, _num_workers):
        """Phase B on a thread pool, bounded by the cycle deadline. Returns (replicated, errors, timed_out)."""
        import time as _time
        from concurrent.futures import as_completed
        _replica_models = self._REPLICA_MODELS
        replicated = 0
        errors = 0
        _timed_out = False
        import concurrent.futures as _cf
        # AUDIT FIX P0-3: do NOT use `with ThreadPoolExecutor(...) as pool:`.
        # The context manager's __exit__ calls shutdown(wait=True), which
        # blocks the scheduler thread on any still-running transfer — an
        # SSH socket can take up to _TIMEOUT_MAX (30min) to error out, far
        # past the 15-min cycle budget. We instead bound the ENTIRE
        # result-collection wait with as_completed(timeout=...) and shut
        # the pool down WITHOUT waiting (cancel_futures) in a finally, so a
        # stuck remote can never block the replication loop (and, behind
        # it, deferred deletes / health checks / admin actions) past the
        # cycle deadline. A pool that may still run such a transfer is
        # discarded the same way; a cleanly finished one is kept.
        pool = self._replication_pool_for(_num_workers)
        _pool_drained = False
        future_map = {}
        _handled = set()
        reset_to_pending = []
        _timed_out_during_wait = False
        try:
            for i, targ in enumerate(_thread_args):
                if _time.monotonic() - _cycle_start > self._CYCLE_TIMEOUT:
                    _timed_out = True
                    reset_to_pending = _thread_args[i:]
                    break
                if i > 0:
                    _time.sleep(_item_delay)
                future = pool.submit(_do_replicate, targ)
                future_map[future] = targ  # plain data tuple for error logging

            # AUDIT FIX P0-3/P1-7: bound the whole completion wait with a
            # single deadline. Previously as_completed() had no timeout,
            # so if every in-flight worker was stuck (no completion to
            # yield) the scheduler thread blocked until a socket timeout
            # fired — potentially double the cycle budget. The iterator
            # now raises TimeoutError once the remaining budget is gone.
            _wait_budget = max(1, self._CYCLE_TIMEOUT - (_time.monotonic() - _cycle_start))
            try:
                for future in as_completed(future_map, timeout=_wait_budget):
                    _remaining_budget = self._CYCLE_TIMEOUT - (_time.monotonic() - _cycle_start)
                    if _remaining_budget <= 0:
                        _timed_out = True
                        _timed_out_during_wait = True
                        break
                    _handled.add(future)
                    try:
                        replica_id, category, res = future.result(timeout=max(1, _remaining_budget))
                        try:
                            ok = _update_replica_status(replica_id, category, res)
                            if ok:
                                replicated += 1
                            else:
                                # 'deferred' = in-flight guard requeue, 'ineligible' =
                                # local-only by policy; neither is an error.
                                if res['status'] not in ('ok', 'stale', 'deferred', 'ineligible'):
                                    errors += 1
                        except (StaleDataError, ObjectDeletedError):
                            # Replica row was deleted concurrently (e.g.
                            # the file/note/thumbnail was removed by a
                            # request while Phase B was running). Benign —
                            # the replica is gone, nothing to update.
                            # StaleDataError = 0-row UPDATE during flush;
                            # ObjectDeletedError = expired row refresh after
                            # commit finds the row already gone. Both mean
                            # the same thing here and must not count as errors.
                            try:
                                db.session.rollback()
                            except Exception:
                                pass
                        except Exception as db_err:
                            print(f'[REPLICATION] DB error updating {category}/{replica_id}: {db_err}')
                            # Count the failure like the sequential path; a row left
                            # 'syncing' is reset to pending and retried with no backoff.
                            try:
                                db.session.rollback()
                                model = _replica_models[category]
                                replica = db.session.get(model, replica_id)
                                if replica and replica.status == 'syncing':
                                    replica.status = 'error'
                                    replica.error_count = (replica.error_count or 0) + 1
                                    replica.last_error = str(db_err)[:500]
                                    db.session.commit()
                            except Exception:
                                try:
                                    db.session.rollback()
                                except Exception:
                                    pass
                            errors += 1
                    except Exception as fut_err:
                        targ = future_map[future]
                        if isinstance(fut_err, _cf.TimeoutError):
                            # AUDIT FIX P1-7: a future that timed out should
                            # be requeued to pending, not marked error — the
                            # transfer may still be in progress.
                            try:
                                model = _replica_models[targ[1]]
                                replica = db.session.get(model, targ[0])
                                if replica and replica.status == 'syncing':
                                    replica.status = 'pending'
                                    db.session.commit()
                            except Exception:
                                try:
                                    db.session.rollback()
                                except Exception:
                                    pass
                            _timed_out = True
                        else:
                            print(f'[REPLICATION] Thread error for {targ[1]}/{targ[2]}: {fut_err}')
                            try:
                                model = _replica_models[targ[1]]
                                replica = db.session.get(model, targ[0])
                                if replica:
                                    replica.status = 'error'
                                    replica.error_count = (replica.error_count or 0) + 1
                                    replica.last_error = str(fut_err)[:500]
                                    db.session.commit()
                            except Exception:
                                try:
                                    db.session.rollback()
                                except Exception:
                                    pass
                            errors += 1
            except _cf.TimeoutError:
                # Overall completion deadline reached with workers still
                # in flight. Flag the cycle as timed out; the in-flight
                # 'syncing' rows are requeued below (and any straggler the
                # next cycle's stale-syncing reset will recover).
                _timed_out = True
                _timed_out_during_wait = True

            if _timed_out and reset_to_pending:
                for remaining in reset_to_pending:
                    model = _replica_models[remaining[1]]
                    replica = db.session.get(model, remaining[0])
                    if replica and replica.status == 'syncing':
                        replica.status = 'pending'
                db.session.commit()
            if _timed_out_during_wait:
                # Requeue futures that never started back to pending. A transfer
                # still running (or finished but not yet read) keeps its
                # 'syncing' row and gets its result applied when it lands, so a
                # completed upload is not thrown away and sent again next cycle.
                _late = []
                for f, targ in future_map.items():
                    if f in _handled:
                        continue
                    if not f.cancel():
                        _late.append((f, targ))
                        continue
                    try:
                        model = _replica_models[targ[1]]
                        replica = db.session.get(model, targ[0])
                        if replica and replica.status == 'syncing':
                            replica.status = 'pending'
                    except Exception:
                        pass
                db.session.commit()
                for f, targ in _late:
                    with self._late_replication_lock:
                        self._late_replication_rows.add((targ[1], targ[0]))
                    f.add_done_callback(
                        lambda fut, cat=targ[1], rid=targ[0]: self._apply_late_replication_result(fut, cat, rid))
                print(f'[REPLICATION] Cycle timed out ({self._CYCLE_TIMEOUT}s) with in-flight workers requeued')
            _pool_drained = not _timed_out and len(_handled) == len(future_map)
        finally:
            # AUDIT FIX P0-3: never wait on stuck transfers. Cancel queued
            # futures and let any already-running ones drain in the
            # background instead of blocking the scheduler.
            if not _pool_drained:
                self._discard_replication_pool(pool)
        return replicated, errors, _timed_out

    def _apply_late_replication_result(self, future, category, replica_id):
        """Done-callback for a transfer that outlived its cycle's wait budget
        (runs in the worker thread, or at once if it had already finished).
        Its row was left 'syncing', so the usual status guards still drop the
        result when a concurrent rewrite reset the row in the meantime."""
        try:
            if future.cancelled() or future.exception() is not None:
                return
            _rid, _cat, res = future.result()
            with self._app.app_context():
                try:
                    replica = db.session.get(self._REPLICA_MODELS[category], replica_id)
                    if replica is not None and replica.status == 'syncing':
                        cycle_local_backend = self._backend_state_snapshot()[1]
                        if self._apply_replication_result(replica_id, category, res, cycle_local_backend, set()):
                            print(f'[REPLICATION] Applied late result for {category}/{replica_id} after the cycle timed out')
                except Exception as e:
                    print(f'[REPLICATION] Could not apply late result for {category}/{replica_id}: {e}')
                    try:
                        db.session.rollback()
                    except Exception:
                        pass
        finally:
            with self._late_replication_lock:
                self._late_replication_rows.discard((category, replica_id))

    def _replicate_sequentially(self, _thread_args, _do_replicate, _update_replica_status, _cycle_start, _item_delay):
        """Phase B in this thread (single worker). Returns (replicated, errors, timed_out)."""
        import time as _time
        _replica_models = self._REPLICA_MODELS
        replicated = 0
        errors = 0
        _timed_out = False
        for i, targ in enumerate(_thread_args):
            if _time.monotonic() - _cycle_start > self._CYCLE_TIMEOUT:
                print(f'[REPLICATION] Cycle timeout ({self._CYCLE_TIMEOUT}s) reached after {replicated} items, will resume next cycle')
                _timed_out = True
                # Reset remaining items back to pending
                for remaining in _thread_args[i:]:
                    model = _replica_models[remaining[1]]
                    r = db.session.get(model, remaining[0])
                    if r and r.status == 'syncing':
                        r.status = 'pending'
                db.session.commit()
                break
            if i > 0:
                _time.sleep(_item_delay)
            replica_id, category, res = _do_replicate(targ)
            try:
                ok = _update_replica_status(replica_id, category, res)
                if ok:
                    replicated += 1
                else:
                    # 'deferred' = in-flight guard requeue, 'ineligible' =
                    # local-only by policy; neither is an error.
                    if res['status'] not in ('ok', 'stale', 'deferred', 'ineligible'):
                        errors += 1
            except (StaleDataError, ObjectDeletedError):
                # Replica row deleted concurrently (file/note/thumbnail
                # removed by a request mid-cycle). Benign — skip.
                # ObjectDeletedError covers the expired-row-refresh-after-
                # commit case that StaleDataError (0-row flush) doesn't.
                try:
                    db.session.rollback()
                except Exception:
                    pass
            except Exception as e:
                print(f'[REPLICATION] Error updating replica status for {category}/{targ[2]}: {e}')
                try:
                    db.session.rollback()
                    model = _replica_models[category]
                    replica = db.session.get(model, replica_id)
                    if replica:
                        replica.status = 'error'
                        replica.error_count = (replica.error_count or 0) + 1
                        replica.last_error = str(e)[:500]
                        db.session.commit()
                except Exception:
                    try:
                        db.session.rollback()
                    except Exception:
                        pass
                errors += 1
        return replicated, errors, _timed_out

    def _promote_nodes_after_writes(self, _succeeded_targets):
        # Promote nodes that accepted writes to 'online' — successful puts
        # prove the node is reachable even if head_bucket health checks fail
        if not _succeeded_targets:
            return
        promoted = []
        promoted_ids = []
        for nid in _succeeded_targets:
            node = db.session.get(StorageNode, nid)
            if node and node.status != 'online':
                old = node.status
                node.status = 'online'
                node.last_seen_at = datetime.now(timezone.utc)
                promoted.append(f'{node.name} ({old} -> online)')
                promoted_ids.append(nid)
        if promoted:
            db.session.commit()
            print(f'[REPLICATION] Promoted nodes to online (successful writes): {", ".join(promoted)}')
        # AUDIT FIX (exhausted-replica recovery on write success): a node
        # that stays 'online' (so the health-check offline->online path
        # never fires) but failed writes long enough to burn
        # MAX_ERROR_RETRIES leaves its replicas stuck in 'error' forever
        # — the triage loop skips exhausted rows and nothing else resets
        # them. A successful write THIS cycle proves the node is accepting
        # writes again, so give its exhausted replicas a fresh start now,
        # not only on a health status transition. Rate-limited per row
        # (min_idle) so one good write per cycle cannot wipe every
        # retry cap and cooldown on the node.
        recovered_total = 0
        for nid in _succeeded_targets:
            recovered_total += self._recover_exhausted_replicas_for_node(
                nid, min_idle=self.EXHAUSTED_REPLICA_REVIVE_INTERVAL)
        # AUDIT FIX (parked tombstones revived only on manual re-enable):
        # a node that just came (back) online gets its parked delete
        # tombstones revived too — only on that transition, never on
        # every successful write, or the retry cap/cooldown would never
        # apply to a node that accepts writes but fails deletes.
        for nid in promoted_ids:
            try:
                _revived = self.reactivate_pending_remote_deletes_for_node(nid)
                if _revived:
                    print(f'[REPLICATION] Re-activated {_revived} parked/deferred remote delete(s) '
                          f'for {self._node_name(nid)} after successful writes')
            except Exception as e:
                print(f'[REPLICATION] Failed to re-activate deferred deletes for node {nid}: {e}')
        if recovered_total:
            try:
                db.session.commit()
                print(f'[REPLICATION] Reset {recovered_total} exhausted replica(s) to pending after successful writes')
            except Exception as e:
                try:
                    db.session.rollback()
                except Exception:
                    pass
                print(f'[REPLICATION] Failed to commit exhausted-replica reset: {e}')

    def _log_replication_cycle(self, _cycle_start, replicated, errors, _timed_out,
                               _use_threads, _num_workers, _verify_checksum, cycle_backends):
        import time as _time
        _elapsed = round(_time.monotonic() - _cycle_start, 1)
        if replicated > 0 or errors > 0 or _timed_out:
            timeout_note = ' (TIMED OUT)' if _timed_out else ''
            workers_note = f' [{_num_workers} workers]' if _use_threads else ''
            # AUDIT FIX M8: be honest about checksum coverage. If
            # verify-checksum is on but any active backend reports
            # `_checksum_supported is False`, the per-replica verification
            # silently degrades to size-only on that backend. Mark this
            # explicitly in the cycle log so operators do not assume full
            # end-to-end hash coverage.
            if _verify_checksum:
                _any_size_only = False
                for _b in cycle_backends.values():
                    if getattr(_b, '_sha256sum_available', None) is False:
                        _any_size_only = True
                        break
                    if getattr(_b, '_checksum_supported', None) is False:
                        _any_size_only = True
                        break
                checksum_note = ' [sha256-verified (size-only on some nodes)]' if _any_size_only else ' [sha256-verified]'
            else:
                checksum_note = ''
            print(f'[REPLICATION] Cycle: {replicated} replicated, {errors} errors in {_elapsed}s{timeout_note}{workers_note}{checksum_note}')
