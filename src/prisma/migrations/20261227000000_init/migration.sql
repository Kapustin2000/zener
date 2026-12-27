-- Zener baseline schema: event store, task graph, executions, scheduler, analytics views.

CREATE FUNCTION public.append_only_violation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'append_only_violation: % rows cannot be updated or deleted', TG_TABLE_NAME
    USING ERRCODE = 'P0001';
END;
$$;

CREATE FUNCTION public.reject_scheduled_job_event_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN RAISE EXCEPTION 'scheduled_job_events is append-only'; END;
$$;

CREATE TABLE public.agent_execution_steps (
    id text NOT NULL,
    "executionId" text NOT NULL,
    "stepOrder" integer NOT NULL,
    "stepType" text NOT NULL,
    name text,
    status text NOT NULL,
    "startedAt" timestamp with time zone NOT NULL,
    "endedAt" timestamp with time zone,
    "outputSummary" text,
    "outputData" jsonb,
    error text,
    CONSTRAINT "agent_execution_steps_stepOrder_check" CHECK (("stepOrder" >= 1))
);

CREATE TABLE public.agent_executions (
    id text NOT NULL,
    "taskId" text,
    "agentId" text,
    "briefPath" text,
    "tabId" text,
    "paneId" text,
    state text NOT NULL,
    attempt integer NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    "completionReason" text,
    "evidenceSource" text,
    "unverifiedReason" text,
    "failureReason" text,
    "failureCode" text,
    "failureCause" text,
    "killReason" text,
    "killSemantics" text,
    "latestSourceEventId" text,
    "sourceSessionSeq" integer,
    "projectId" text,
    "modelId" text NOT NULL,
    role text NOT NULL,
    "scopeKind" text,
    "scopeId" text,
    "parentExecutionId" text,
    admission text,
    "startedAt" timestamp with time zone NOT NULL,
    "endedAt" timestamp with time zone,
    outcome text,
    reason text,
    "startSourceEventId" text,
    "endSourceEventId" text,
    CONSTRAINT agent_execution_attempt_check CHECK ((attempt >= 1)),
    CONSTRAINT agent_executions_attempt_check CHECK ((attempt >= 1)),
    CONSTRAINT agent_executions_role_check CHECK ((role = ANY (ARRAY['orchestrator'::text, 'leaf'::text]))),
    CONSTRAINT agent_executions_scope_kind_check CHECK ((("scopeKind" IS NULL) OR ("scopeKind" = ANY (ARRAY['project'::text, 'prd'::text, 'epic'::text, 'task'::text])))),
    CONSTRAINT agent_executions_scope_pair_check CHECK (((("scopeKind" IS NULL) AND ("scopeId" IS NULL)) OR (("scopeKind" IS NOT NULL) AND ("scopeId" IS NOT NULL)))),
    CONSTRAINT agent_executions_state_check CHECK ((state = ANY (ARRAY['admitted'::text, 'started'::text, 'running'::text, 'completed'::text, 'failed'::text, 'retryable'::text, 'contact_unknown'::text, 'verified'::text, 'pane_reclaimable'::text, 'killed'::text])))
);

CREATE TABLE public.companies (
    id text NOT NULL,
    name text NOT NULL,
    status text,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL
);

CREATE TABLE public.event_stream (
    "streamId" bigint NOT NULL,
    "sessionId" text NOT NULL,
    "sessionSeq" integer NOT NULL,
    id text NOT NULL,
    "schemaVersion" integer NOT NULL,
    "recordedAt" timestamp with time zone NOT NULL,
    "sourceAt" timestamp with time zone,
    "eventType" text NOT NULL,
    "agentId" text NOT NULL,
    "hostId" text NOT NULL,
    "runId" text,
    "taskId" text,
    "rawEventBytes" bytea NOT NULL,
    "rawEventSha256" bytea NOT NULL,
    "previousEventSha256" bytea,
    "eventSha256" bytea,
    "redactionApplied" boolean NOT NULL,
    "redactionCount" integer NOT NULL,
    "redactionKinds" jsonb NOT NULL,
    "importManifestId" bigint NOT NULL,
    CONSTRAINT event_stream_redaction_count_check CHECK (("redactionCount" >= 0)),
    CONSTRAINT event_stream_session_seq_check CHECK (("sessionSeq" >= 1))
);

CREATE FUNCTION public.ea_usage_per_model_day_for(d date) RETURNS TABLE(day text, provider text, model text, calls bigint, input_tokens_exact numeric, output_tokens_exact numeric, calls_input_unknown bigint)
    LANGUAGE sql STABLE
    AS $$ SELECT d::text, x.provider, x.model, count(*), COALESCE(sum(x.input_tokens), 0), COALESCE(sum(x.output_tokens), 0), count(*) FILTER (WHERE x.input_tokens IS NULL) FROM (SELECT COALESCE(p.j->'payload'->>'provider', 'UNKNOWN') AS provider, COALESCE(p.j->'payload'->>'model', 'UNKNOWN') AS model, CASE WHEN p.j->'payload'->'input_tokens'->>'classification' = 'EXACT' THEN (p.j->'payload'->'input_tokens'->>'value')::bigint END AS input_tokens, CASE WHEN p.j->'payload'->'output_tokens'->>'classification' = 'EXACT' THEN (p.j->'payload'->'output_tokens'->>'value')::bigint END AS output_tokens FROM public.event_stream s CROSS JOIN LATERAL (SELECT convert_from(s."rawEventBytes", 'UTF8')::jsonb AS j) p WHERE s."eventType" = 'usage_recorded' AND s."recordedAt" >= (d::timestamp AT TIME ZONE 'UTC') AND s."recordedAt" < ((d + 1)::timestamp AT TIME ZONE 'UTC')) x GROUP BY x.provider, x.model ORDER BY x.provider, x.model $$;

CREATE VIEW public.ea_child_runs AS
 SELECT e.run_id,
    max(e.task_id) AS task_id,
    min(e.started_at) FILTER (WHERE (e.event_type = 'child_started'::text)) AS started_at,
        CASE
            WHEN (count(*) FILTER (WHERE (e.event_type = ANY (ARRAY['child_completed'::text, 'child_failed'::text]))) > 0) THEN max(e.ended_at) FILTER (WHERE (e.event_type = ANY (ARRAY['child_completed'::text, 'child_failed'::text])))
            ELSE max(e.ended_at) FILTER (WHERE (e.event_type = 'child_killed'::text))
        END AS ended_at,
        CASE
            WHEN (count(*) FILTER (WHERE (e.event_type = ANY (ARRAY['child_completed'::text, 'child_failed'::text]))) > 0) THEN (array_agg(e.event_type ORDER BY e.recorded_at DESC) FILTER (WHERE (e.event_type = ANY (ARRAY['child_completed'::text, 'child_failed'::text]))))[1]
            WHEN (count(*) FILTER (WHERE (e.event_type = 'child_killed'::text)) > 0) THEN 'child_killed'::text
            ELSE NULL::text
        END AS terminal_event,
    EXTRACT(epoch FROM (
        CASE
            WHEN (count(*) FILTER (WHERE (e.event_type = ANY (ARRAY['child_completed'::text, 'child_failed'::text]))) > 0) THEN max(e.ended_at) FILTER (WHERE (e.event_type = ANY (ARRAY['child_completed'::text, 'child_failed'::text])))
            ELSE max(e.ended_at) FILTER (WHERE (e.event_type = 'child_killed'::text))
        END - min(e.started_at) FILTER (WHERE (e.event_type = 'child_started'::text)))) AS duration_s
   FROM ( SELECT s."recordedAt" AS recorded_at,
            s."eventType" AS event_type,
            COALESCE(((p.j -> 'correlation'::text) ->> 'run_id'::text), s."runId") AS run_id,
            COALESCE(((p.j -> 'correlation'::text) ->> 'task_id'::text), s."taskId") AS task_id,
                CASE
                    WHEN (s."eventType" = 'child_started'::text) THEN COALESCE(((((p.j -> 'payload'::text) -> 'record'::text) ->> 'created_at'::text))::timestamp with time zone, s."recordedAt")
                    ELSE NULL::timestamp with time zone
                END AS started_at,
                CASE
                    WHEN (s."eventType" = ANY (ARRAY['child_completed'::text, 'child_failed'::text, 'child_killed'::text])) THEN COALESCE(((((p.j -> 'payload'::text) -> 'record'::text) ->> 'updated_at'::text))::timestamp with time zone, s."recordedAt")
                    ELSE NULL::timestamp with time zone
                END AS ended_at
           FROM (public.event_stream s
             CROSS JOIN LATERAL ( SELECT (convert_from(s."rawEventBytes", 'UTF8'::name))::jsonb AS j) p)
          WHERE ((s."eventType" = ANY (ARRAY['child_started'::text, 'child_completed'::text, 'child_failed'::text, 'child_killed'::text])) AND (s."recordedAt" >= (now() - '90 days'::interval)))) e
  WHERE (e.run_id IS NOT NULL)
  GROUP BY e.run_id;

CREATE VIEW public.ea_failure_rate_daily AS
 SELECT ((ea_child_runs.started_at AT TIME ZONE 'UTC'::text))::date AS day,
    count(*) AS child_runs,
    count(*) FILTER (WHERE (ea_child_runs.terminal_event = 'child_failed'::text)) AS failed,
    count(*) FILTER (WHERE (ea_child_runs.terminal_event = 'child_killed'::text)) AS killed,
    round(((count(*) FILTER (WHERE (ea_child_runs.terminal_event = 'child_failed'::text)))::numeric / (NULLIF(count(*), 0))::numeric), 4) AS failure_rate
   FROM public.ea_child_runs
  WHERE (ea_child_runs.started_at IS NOT NULL)
  GROUP BY (((ea_child_runs.started_at AT TIME ZONE 'UTC'::text))::date);

CREATE VIEW public.ea_rollback_rate_daily AS
 SELECT r.day,
    count(*) AS run_ends,
    count(*) FILTER (WHERE (r.outcome = 'completed'::text)) AS completed,
    count(*) FILTER (WHERE (r.outcome = 'voided'::text)) AS rolled_back,
    count(*) FILTER (WHERE ((r.outcome <> ALL (ARRAY['completed'::text, 'voided'::text])) OR (r.outcome IS NULL))) AS other,
    round(((count(*) FILTER (WHERE (r.outcome = 'voided'::text)))::numeric / (NULLIF(count(*), 0))::numeric), 4) AS rollback_rate
   FROM ( SELECT ((s."recordedAt" AT TIME ZONE 'UTC'::text))::date AS day,
            (((convert_from(s."rawEventBytes", 'UTF8'::name))::jsonb -> 'payload'::text) ->> 'outcome'::text) AS outcome
           FROM public.event_stream s
          WHERE ((s."eventType" = 'run_end'::text) AND (s."recordedAt" >= (now() - '90 days'::interval)))) r
  GROUP BY r.day;

CREATE VIEW public.ea_stuck_leaves AS
 SELECT ea_child_runs.run_id,
    ea_child_runs.task_id,
    ea_child_runs.started_at,
    (EXTRACT(epoch FROM (now() - ea_child_runs.started_at)))::bigint AS age_s
   FROM public.ea_child_runs
  WHERE ((ea_child_runs.ended_at IS NULL) AND (ea_child_runs.started_at < (now() - '06:00:00'::interval)));

CREATE VIEW public.ea_task_duration AS
 SELECT ea_child_runs.task_id,
    count(*) AS finished_runs,
    round((percentile_cont((0.5)::double precision) WITHIN GROUP (ORDER BY ((ea_child_runs.duration_s)::double precision)))::numeric, 1) AS p50_s,
    round((percentile_cont((0.9)::double precision) WITHIN GROUP (ORDER BY ((ea_child_runs.duration_s)::double precision)))::numeric, 1) AS p90_s,
    round(max(ea_child_runs.duration_s), 1) AS max_s
   FROM public.ea_child_runs
  WHERE ((ea_child_runs.duration_s IS NOT NULL) AND (ea_child_runs.task_id IS NOT NULL))
  GROUP BY ea_child_runs.task_id;

CREATE VIEW public.ea_usage_events AS
 SELECT s."streamId" AS stream_id,
    s."recordedAt" AS recorded_at,
    ((s."recordedAt" AT TIME ZONE 'UTC'::text))::date AS day,
    COALESCE(((p.j -> 'payload'::text) ->> 'provider'::text), 'UNKNOWN'::text) AS provider,
    COALESCE(((p.j -> 'payload'::text) ->> 'model'::text), 'UNKNOWN'::text) AS model,
    COALESCE(((p.j -> 'payload'::text) ->> 'task_id'::text), ((p.j -> 'correlation'::text) ->> 'task_id'::text), 'UNKNOWN'::text) AS task_id,
    COALESCE(((p.j -> 'payload'::text) ->> 'run_id'::text), s."runId", 'UNKNOWN'::text) AS run_id,
        CASE
            WHEN ((((p.j -> 'payload'::text) -> 'input_tokens'::text) ->> 'classification'::text) = 'EXACT'::text) THEN ((((p.j -> 'payload'::text) -> 'input_tokens'::text) ->> 'value'::text))::bigint
            ELSE NULL::bigint
        END AS input_tokens,
        CASE
            WHEN ((((p.j -> 'payload'::text) -> 'output_tokens'::text) ->> 'classification'::text) = 'EXACT'::text) THEN ((((p.j -> 'payload'::text) -> 'output_tokens'::text) ->> 'value'::text))::bigint
            ELSE NULL::bigint
        END AS output_tokens
   FROM (public.event_stream s
     CROSS JOIN LATERAL ( SELECT (convert_from(s."rawEventBytes", 'UTF8'::name))::jsonb AS j) p)
  WHERE (s."eventType" = 'usage_recorded'::text);

CREATE VIEW public.ea_usage_per_model_day AS
 SELECT ea_usage_events.day,
    ea_usage_events.provider,
    ea_usage_events.model,
    count(*) AS calls,
    COALESCE(sum(ea_usage_events.input_tokens), (0)::numeric) AS input_tokens_exact,
    COALESCE(sum(ea_usage_events.output_tokens), (0)::numeric) AS output_tokens_exact,
    count(*) FILTER (WHERE (ea_usage_events.input_tokens IS NULL)) AS calls_input_unknown
   FROM public.ea_usage_events
  GROUP BY ea_usage_events.day, ea_usage_events.provider, ea_usage_events.model;

CREATE VIEW public.ea_usage_per_task AS
 SELECT ea_usage_events.task_id,
    ea_usage_events.model,
    count(*) AS calls,
    COALESCE(sum(ea_usage_events.input_tokens), (0)::numeric) AS input_tokens_exact,
    COALESCE(sum(ea_usage_events.output_tokens), (0)::numeric) AS output_tokens_exact,
    min(ea_usage_events.day) AS first_day,
    max(ea_usage_events.day) AS last_day
   FROM public.ea_usage_events
  GROUP BY ea_usage_events.task_id, ea_usage_events.model;

CREATE TABLE public.epics (
    id text NOT NULL,
    "projectIdentityId" bigint,
    "prdIdentityId" bigint,
    name text NOT NULL,
    description text,
    status text NOT NULL,
    "createdByEventId" text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    content jsonb,
    CONSTRAINT epic_status_check CHECK ((status = ANY (ARRAY['DRAFT'::text, 'READY'::text, 'IN_PROGRESS'::text, 'DONE'::text, 'VOID'::text, 'ABANDONED'::text, 'ARCHIVED'::text])))
);

ALTER TABLE public.event_stream ALTER COLUMN "streamId" ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.event_stream_stream_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.identity_for_events (
    "eventId" text NOT NULL,
    dimension text NOT NULL,
    "identityValueId" bigint NOT NULL
);

CREATE TABLE public.identity_values (
    id bigint NOT NULL,
    dimension text NOT NULL,
    presence text NOT NULL,
    value text,
    CONSTRAINT identity_value_check CHECK ((((presence = 'UNKNOWN'::text) AND (value IS NULL)) OR ((presence = 'SUPPLIED'::text) AND (value IS NOT NULL)))),
    CONSTRAINT identity_value_presence_check CHECK ((presence = ANY (ARRAY['UNKNOWN'::text, 'SUPPLIED'::text])))
);

ALTER TABLE public.identity_values ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.identity_value_identity_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.import_manifests (
    id bigint NOT NULL,
    "sourceKind" text NOT NULL,
    "selectionJson" jsonb NOT NULL,
    "entriesSha256" bytea NOT NULL,
    "sourceEventCount" bigint NOT NULL,
    "sourceByteCount" bigint NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    status text NOT NULL,
    CONSTRAINT import_manifest_source_kind_check CHECK (("sourceKind" = 'jsonl'::text)),
    CONSTRAINT import_manifest_status_check CHECK ((status = ANY (ARRAY['staged'::text, 'verified'::text, 'published'::text, 'quarantined'::text])))
);

ALTER TABLE public.import_manifests ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.import_manifest_manifest_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.migration_progress (
    "manifestDigest" bytea NOT NULL,
    "nextRecord" bigint NOT NULL,
    "totalRecords" bigint NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.models (
    id text NOT NULL,
    "providerId" text NOT NULL,
    "defaultThinking" text
);

CREATE TABLE public.prds (
    id text NOT NULL,
    "projectIdentityId" bigint,
    name text NOT NULL,
    problem text NOT NULL,
    solution text NOT NULL,
    "successCriteria" text NOT NULL,
    "outOfScope" text NOT NULL,
    status text NOT NULL,
    "createdByEventId" text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    content jsonb,
    CONSTRAINT prd_status_check CHECK ((status = ANY (ARRAY['DRAFT'::text, 'PARKED'::text, 'READY'::text, 'ACTIVE'::text, 'DONE'::text, 'VOID'::text, 'ABANDONED'::text, 'ARCHIVED'::text])))
);

CREATE TABLE public.products (
    id text NOT NULL,
    "repositoryPath" text NOT NULL,
    remote text NOT NULL,
    "stateRoot" text NOT NULL,
    status text NOT NULL,
    policy jsonb NOT NULL,
    "companyId" text,
    CONSTRAINT product_registry_status_check CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text, 'disabled'::text])))
);

CREATE TABLE public.projector_applied_events (
    "eventId" text NOT NULL,
    "rawEventSha256" text NOT NULL,
    "eventType" text NOT NULL,
    "sourceSessionId" text,
    "sourceSessionSeq" integer,
    "appliedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.projector_checkpoints (
    path text NOT NULL,
    "fileIdentity" text,
    "committedOffset" bigint NOT NULL,
    "prefixSha256" text NOT NULL,
    size bigint NOT NULL,
    "mtimeMs" double precision NOT NULL
);

CREATE TABLE public.projects (
    id text NOT NULL,
    "productId" text NOT NULL,
    name text NOT NULL,
    description text,
    status text NOT NULL,
    "createdByEventId" text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    content jsonb,
    "deletedAt" timestamp(6) with time zone,
    CONSTRAINT project_status_check CHECK ((status = ANY (ARRAY['ACTIVE'::text, 'DONE'::text, 'VOID'::text, 'ABANDONED'::text, 'ARCHIVED'::text])))
);

CREATE TABLE public.providers (
    id text NOT NULL,
    name text NOT NULL
);

CREATE TABLE public.scheduled_job_events (
    event_id bigint NOT NULL,
    job_name text NOT NULL,
    event_type text NOT NULL,
    payload jsonb NOT NULL,
    actor text DEFAULT 'unknown'::text NOT NULL,
    idempotency_key text,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT scheduled_job_events_event_type_check CHECK ((event_type = ANY (ARRAY['scheduled_job_upserted'::text, 'scheduled_job_paused'::text, 'scheduled_job_resumed'::text, 'scheduled_job_removed'::text, 'scheduled_job_fired'::text, 'scheduled_job_deferred'::text, 'scheduled_job_skipped'::text])))
);

ALTER TABLE public.scheduled_job_events ALTER COLUMN event_id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.scheduled_job_events_event_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.scheduler_jobs (
    name text NOT NULL,
    cron_expr text,
    interval_ms bigint,
    task_card text NOT NULL,
    agent_file text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    thinking text,
    active_window text,
    max_parallel integer DEFAULT 1 NOT NULL,
    owner_gate boolean DEFAULT false NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    timezone text DEFAULT 'UTC'::text NOT NULL,
    last_run_at timestamp with time zone,
    next_run_at timestamp with time zone,
    deleted_at timestamp with time zone,
    idempotency_key text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT scheduler_jobs_active_window_check CHECK (((active_window IS NULL) OR (active_window ~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]-(?:[01][0-9]|2[0-3]):[0-5][0-9]$'::text))),
    CONSTRAINT scheduler_jobs_agent_file_check CHECK ((btrim(agent_file) <> ''::text)),
    CONSTRAINT scheduler_jobs_check CHECK (((cron_expr IS NOT NULL) <> (interval_ms IS NOT NULL))),
    CONSTRAINT scheduler_jobs_interval_ms_check CHECK (((interval_ms IS NULL) OR (interval_ms > 0))),
    CONSTRAINT scheduler_jobs_max_parallel_check CHECK ((max_parallel > 0))
);

CREATE TABLE public.session_bindings (
    id bigint NOT NULL,
    "executionId" text NOT NULL,
    "taskId" text,
    "piSessionId" text,
    status text NOT NULL,
    reason text,
    source text NOT NULL,
    "recordedAt" timestamp with time zone NOT NULL,
    "sourceEventId" text,
    CONSTRAINT session_binding_status_check CHECK ((status = ANY (ARRAY['bound'::text, 'not_reported'::text])))
);

ALTER TABLE public.session_bindings ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.session_binding_binding_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.stories (
    id text NOT NULL,
    "projectIdentityId" bigint,
    "prdIdentityId" bigint,
    "epicIdentityId" bigint,
    "epicAbsenceReason" text,
    title text NOT NULL,
    description text,
    status text NOT NULL,
    "createdByEventId" text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    content jsonb,
    CONSTRAINT story_epic_absence_reason_check CHECK ((("epicAbsenceReason" IS NULL) OR ("epicAbsenceReason" = ANY (ARRAY['context_not_supplied'::text, 'intake_insufficient'::text, 'dimension_not_yet_assigned'::text, 'historical_event'::text])))),
    CONSTRAINT story_status_check CHECK ((status = ANY (ARRAY['DRAFT'::text, 'READY'::text, 'IN_PROGRESS'::text, 'DONE'::text, 'VOID'::text, 'ABANDONED'::text, 'ARCHIVED'::text])))
);

CREATE TABLE public.task_dependencies (
    "taskId" text NOT NULL,
    "dependsOnTaskId" text NOT NULL,
    kind text NOT NULL,
    CONSTRAINT task_dependency_kind_check CHECK ((kind = ANY (ARRAY['ordinary'::text, 'contract'::text]))),
    CONSTRAINT task_dependency_no_self_edge CHECK (("taskId" <> "dependsOnTaskId"))
);

CREATE TABLE public.task_parallel_hints (
    "taskId" text NOT NULL,
    "parallelWithTaskId" text NOT NULL,
    CONSTRAINT task_parallel_hints_canonical_order CHECK (("taskId" < "parallelWithTaskId")),
    CONSTRAINT task_parallel_hints_no_self_edge CHECK (("taskId" <> "parallelWithTaskId"))
);

CREATE TABLE public.task_state_events (
    id bigint NOT NULL,
    "entityKind" text NOT NULL,
    "entityId" text NOT NULL,
    "fromStatus" text,
    "toStatus" text NOT NULL,
    "recordedAt" timestamp with time zone NOT NULL,
    "sourceAt" timestamp with time zone,
    "sourceEventId" text,
    actor text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT task_state_events_entity_kind_check CHECK (("entityKind" = ANY (ARRAY['project'::text, 'prd'::text, 'epic'::text, 'story'::text, 'task'::text, 'agent_execution'::text])))
);

ALTER TABLE public.task_state_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.task_state_event_task_state_event_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.tasks (
    id text NOT NULL,
    "productId" text NOT NULL,
    "storyIdentityId" bigint,
    title text NOT NULL,
    "taskCardPath" text,
    status text NOT NULL,
    priority integer,
    "createdByEventId" text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    "requiredProvider" text,
    "requiredModel" text,
    "requiredThinking" text,
    "ownedPaths" text[] DEFAULT ARRAY[]::text[] NOT NULL,
    reversibility text,
    "estimatedCost" numeric(20,6),
    "checkCommand" text,
    description text,
    content jsonb,
    CONSTRAINT task_estimated_cost_check CHECK ((("estimatedCost" IS NULL) OR ("estimatedCost" >= (0)::numeric))),
    CONSTRAINT task_reversibility_check CHECK (((reversibility IS NULL) OR (reversibility = ANY (ARRAY['reversible'::text, 'experimental'::text, 'hard_to_reverse'::text])))),
    CONSTRAINT task_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'ready'::text, 'dispatched'::text, 'blocked'::text, 'completed'::text, 'failed'::text, 'abandoned'::text, 'cancelled'::text])))
);

CREATE TABLE public.usage_records (
    id bigint NOT NULL,
    "taskId" text,
    "executionId" text NOT NULL,
    source text NOT NULL,
    "recordedAt" timestamp with time zone NOT NULL,
    "inputTokensValue" bigint,
    "inputTokensClassification" text NOT NULL,
    "outputTokensValue" bigint,
    "outputTokensClassification" text NOT NULL,
    "cacheReadTokensValue" bigint,
    "cacheReadTokensClassification" text NOT NULL,
    "cacheWriteTokensValue" bigint,
    "cacheWriteTokensClassification" text NOT NULL,
    "reasoningTokensValue" bigint,
    "reasoningTokensClassification" text NOT NULL,
    "totalTokensValue" bigint,
    "totalTokensClassification" text NOT NULL,
    "durationMsValue" bigint,
    "durationClassification" text NOT NULL,
    "costUsdValue" numeric(12,6),
    "costClassification" text NOT NULL,
    "sourceEventId" text,
    "sourceAt" timestamp with time zone,
    "modelId" text NOT NULL,
    CONSTRAINT usage_record_cache_read_tokens_classification_check CHECK (("cacheReadTokensClassification" = ANY (ARRAY['EXACT'::text, 'APPROXIMATE'::text, 'UNKNOWN'::text]))),
    CONSTRAINT usage_record_cache_write_tokens_classification_check CHECK (("cacheWriteTokensClassification" = ANY (ARRAY['EXACT'::text, 'APPROXIMATE'::text, 'UNKNOWN'::text]))),
    CONSTRAINT usage_record_check CHECK ((("inputTokensValue" IS NULL) OR ("inputTokensClassification" <> 'UNKNOWN'::text))),
    CONSTRAINT usage_record_check1 CHECK ((("outputTokensValue" IS NULL) OR ("outputTokensClassification" <> 'UNKNOWN'::text))),
    CONSTRAINT usage_record_check2 CHECK ((("cacheReadTokensValue" IS NULL) OR ("cacheReadTokensClassification" <> 'UNKNOWN'::text))),
    CONSTRAINT usage_record_check3 CHECK ((("cacheWriteTokensValue" IS NULL) OR ("cacheWriteTokensClassification" <> 'UNKNOWN'::text))),
    CONSTRAINT usage_record_check4 CHECK ((("reasoningTokensValue" IS NULL) OR ("reasoningTokensClassification" <> 'UNKNOWN'::text))),
    CONSTRAINT usage_record_check5 CHECK ((("totalTokensValue" IS NULL) OR ("totalTokensClassification" <> 'UNKNOWN'::text))),
    CONSTRAINT usage_record_check6 CHECK ((("durationMsValue" IS NULL) OR ("durationClassification" <> 'UNKNOWN'::text))),
    CONSTRAINT usage_record_check7 CHECK ((("costUsdValue" IS NULL) OR ("costClassification" <> 'UNKNOWN'::text))),
    CONSTRAINT usage_record_cost_classification_check CHECK (("costClassification" = ANY (ARRAY['EXACT'::text, 'APPROXIMATE'::text, 'UNKNOWN'::text]))),
    CONSTRAINT usage_record_duration_classification_check CHECK (("durationClassification" = ANY (ARRAY['EXACT'::text, 'APPROXIMATE'::text, 'UNKNOWN'::text]))),
    CONSTRAINT usage_record_input_tokens_classification_check CHECK (("inputTokensClassification" = ANY (ARRAY['EXACT'::text, 'APPROXIMATE'::text, 'UNKNOWN'::text]))),
    CONSTRAINT usage_record_output_tokens_classification_check CHECK (("outputTokensClassification" = ANY (ARRAY['EXACT'::text, 'APPROXIMATE'::text, 'UNKNOWN'::text]))),
    CONSTRAINT usage_record_reasoning_tokens_classification_check CHECK (("reasoningTokensClassification" = ANY (ARRAY['EXACT'::text, 'APPROXIMATE'::text, 'UNKNOWN'::text]))),
    CONSTRAINT usage_record_total_tokens_classification_check CHECK (("totalTokensClassification" = ANY (ARRAY['EXACT'::text, 'APPROXIMATE'::text, 'UNKNOWN'::text])))
);

ALTER TABLE public.usage_records ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.usage_record_usage_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

ALTER TABLE ONLY public.agent_executions
    ADD CONSTRAINT agent_execution_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.agent_execution_steps
    ADD CONSTRAINT agent_execution_steps_execution_order_key UNIQUE ("executionId", "stepOrder");

ALTER TABLE ONLY public.agent_execution_steps
    ADD CONSTRAINT agent_execution_steps_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.companies
    ADD CONSTRAINT companies_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.epics
    ADD CONSTRAINT epic_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.event_stream
    ADD CONSTRAINT event_stream_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.event_stream
    ADD CONSTRAINT "event_stream_sessionId_sessionSeq_key" UNIQUE ("sessionId", "sessionSeq");

ALTER TABLE ONLY public.identity_for_events
    ADD CONSTRAINT identity_for_event_pkey PRIMARY KEY ("eventId", dimension);

ALTER TABLE ONLY public.identity_values
    ADD CONSTRAINT identity_value_dimension_presence_value_key UNIQUE NULLS NOT DISTINCT (dimension, presence, value);

ALTER TABLE ONLY public.identity_values
    ADD CONSTRAINT identity_value_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.import_manifests
    ADD CONSTRAINT import_manifest_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.migration_progress
    ADD CONSTRAINT migration_progress_pkey PRIMARY KEY ("manifestDigest");

ALTER TABLE ONLY public.models
    ADD CONSTRAINT models_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.prds
    ADD CONSTRAINT prd_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.products
    ADD CONSTRAINT products_id_key UNIQUE NULLS NOT DISTINCT (id);

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT project_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.projector_applied_events
    ADD CONSTRAINT projector_applied_event_pkey PRIMARY KEY ("eventId");

ALTER TABLE ONLY public.projector_checkpoints
    ADD CONSTRAINT projector_checkpoint_pkey PRIMARY KEY (path);

ALTER TABLE ONLY public.providers
    ADD CONSTRAINT providers_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.scheduled_job_events
    ADD CONSTRAINT scheduled_job_events_pkey PRIMARY KEY (event_id);

ALTER TABLE ONLY public.scheduler_jobs
    ADD CONSTRAINT scheduler_jobs_idempotency_key_key UNIQUE (idempotency_key);

ALTER TABLE ONLY public.scheduler_jobs
    ADD CONSTRAINT scheduler_jobs_pkey PRIMARY KEY (name);

ALTER TABLE ONLY public.session_bindings
    ADD CONSTRAINT session_binding_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.session_bindings
    ADD CONSTRAINT "session_binding_runId_piSessionId_key" UNIQUE NULLS NOT DISTINCT ("executionId", "piSessionId");

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT story_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.task_dependencies
    ADD CONSTRAINT task_dependency_pkey PRIMARY KEY ("taskId", "dependsOnTaskId", kind);

ALTER TABLE ONLY public.task_parallel_hints
    ADD CONSTRAINT task_parallel_hints_pkey PRIMARY KEY ("taskId", "parallelWithTaskId");

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT task_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.task_state_events
    ADD CONSTRAINT "task_state_event_entityKind_entityId_sourceEventId_key" UNIQUE NULLS NOT DISTINCT ("entityKind", "entityId", "sourceEventId");

ALTER TABLE ONLY public.task_state_events
    ADD CONSTRAINT task_state_event_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.usage_records
    ADD CONSTRAINT usage_record_pkey PRIMARY KEY (id);

CREATE INDEX agent_execution_steps_execution_order_idx ON public.agent_execution_steps USING btree ("executionId", "stepOrder");

CREATE INDEX agent_executions_agent_idx ON public.agent_executions USING btree ("agentId");

CREATE INDEX agent_executions_model_idx ON public.agent_executions USING btree ("modelId");

CREATE INDEX agent_executions_parent_idx ON public.agent_executions USING btree ("parentExecutionId");

CREATE INDEX agent_executions_project_state_idx ON public.agent_executions USING btree ("projectId", state);

CREATE INDEX agent_executions_scope_idx ON public.agent_executions USING btree ("scopeKind", "scopeId");

CREATE INDEX agent_executions_task_idx ON public.agent_executions USING btree ("taskId");

CREATE INDEX epics_prd_identity_idx ON public.epics USING btree ("prdIdentityId");

CREATE INDEX epics_project_identity_idx ON public.epics USING btree ("projectIdentityId");

CREATE INDEX event_stream_import_manifest_idx ON public.event_stream USING btree ("importManifestId");

CREATE INDEX event_stream_integrity_scan_idx ON public.event_stream USING btree ("sessionId", "sessionSeq") INCLUDE ("streamId", "importManifestId", id, "rawEventSha256", "previousEventSha256", "eventSha256");

CREATE INDEX event_stream_type_recorded_idx ON public.event_stream USING btree ("eventType", "recordedAt");

CREATE INDEX identity_for_events_value_idx ON public.identity_for_events USING btree ("identityValueId");

CREATE UNIQUE INDEX import_manifest_entries_sha256_uq ON public.import_manifests USING btree ("entriesSha256");

CREATE INDEX models_provider_idx ON public.models USING btree ("providerId");

CREATE INDEX prds_project_identity_idx ON public.prds USING btree ("projectIdentityId");

CREATE INDEX products_company_idx ON public.products USING btree ("companyId");

CREATE INDEX projects_product_idx ON public.projects USING btree ("productId");

CREATE UNIQUE INDEX scheduled_job_decision_slot_idx ON public.scheduled_job_events USING btree (job_name, ((payload ->> 'scheduled_slot'::text))) WHERE (event_type = ANY (ARRAY['scheduled_job_fired'::text, 'scheduled_job_deferred'::text, 'scheduled_job_skipped'::text]));

CREATE UNIQUE INDEX scheduled_job_events_idempotency_idx ON public.scheduled_job_events USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);

CREATE INDEX scheduled_job_events_name_idx ON public.scheduled_job_events USING btree (job_name, event_id);

CREATE INDEX session_bindings_execution_idx ON public.session_bindings USING btree ("executionId");

CREATE INDEX session_bindings_task_idx ON public.session_bindings USING btree ("taskId");

CREATE INDEX stories_epic_identity_idx ON public.stories USING btree ("epicIdentityId");

CREATE INDEX stories_prd_identity_idx ON public.stories USING btree ("prdIdentityId");

CREATE INDEX stories_project_identity_idx ON public.stories USING btree ("projectIdentityId");

CREATE INDEX task_dependencies_prerequisite_idx_v8 ON public.task_dependencies USING btree ("dependsOnTaskId");

CREATE INDEX task_dependencies_task_idx_v8 ON public.task_dependencies USING btree ("taskId");

CREATE INDEX task_dependency_prerequisite_idx ON public.task_dependencies USING btree ("dependsOnTaskId");

CREATE INDEX task_dependency_task_idx ON public.task_dependencies USING btree ("taskId");

CREATE INDEX task_parallel_hints_reverse_idx ON public.task_parallel_hints USING btree ("parallelWithTaskId");

CREATE INDEX task_state_event_entity_idx ON public.task_state_events USING btree ("entityKind", "entityId", "recordedAt");

CREATE INDEX task_state_events_entity_idx_v8 ON public.task_state_events USING btree ("entityKind", "entityId", "recordedAt");

CREATE INDEX tasks_product_idx ON public.tasks USING btree ("productId");

CREATE INDEX tasks_story_identity_idx ON public.tasks USING btree ("storyIdentityId");

CREATE INDEX usage_records_execution_idx ON public.usage_records USING btree ("executionId");

CREATE INDEX usage_records_model_idx ON public.usage_records USING btree ("modelId");

CREATE INDEX usage_records_source_event_idx ON public.usage_records USING btree ("sourceEventId");

CREATE INDEX usage_records_task_idx ON public.usage_records USING btree ("taskId");

CREATE TRIGGER scheduled_job_events_append_only BEFORE DELETE OR UPDATE ON public.scheduled_job_events FOR EACH ROW EXECUTE FUNCTION public.reject_scheduled_job_event_mutation();

CREATE TRIGGER trg_event_stream_append_only BEFORE DELETE OR UPDATE ON public.event_stream FOR EACH ROW EXECUTE FUNCTION public.append_only_violation();

CREATE TRIGGER trg_identity_for_event_append_only BEFORE DELETE OR UPDATE ON public.identity_for_events FOR EACH ROW EXECUTE FUNCTION public.append_only_violation();

CREATE TRIGGER trg_identity_value_append_only BEFORE DELETE OR UPDATE ON public.identity_values FOR EACH ROW EXECUTE FUNCTION public.append_only_violation();

ALTER TABLE ONLY public.agent_execution_steps
    ADD CONSTRAINT "agent_execution_steps_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES public.agent_executions(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.agent_executions
    ADD CONSTRAINT agent_executions_endsourceeventid_fkey FOREIGN KEY ("endSourceEventId") REFERENCES public.event_stream(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.agent_executions
    ADD CONSTRAINT agent_executions_latestsourceeventid_fkey FOREIGN KEY ("latestSourceEventId") REFERENCES public.event_stream(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.agent_executions
    ADD CONSTRAINT agent_executions_parentexecutionid_fkey FOREIGN KEY ("parentExecutionId") REFERENCES public.agent_executions(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.agent_executions
    ADD CONSTRAINT agent_executions_projectid_fkey FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.agent_executions
    ADD CONSTRAINT agent_executions_startsourceeventid_fkey FOREIGN KEY ("startSourceEventId") REFERENCES public.event_stream(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.agent_executions
    ADD CONSTRAINT agent_executions_taskid_fkey FOREIGN KEY ("taskId") REFERENCES public.tasks(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.epics
    ADD CONSTRAINT "epic_prdIdentityId_fkey" FOREIGN KEY ("prdIdentityId") REFERENCES public.identity_values(id);

ALTER TABLE ONLY public.epics
    ADD CONSTRAINT "epic_projectIdentityId_fkey" FOREIGN KEY ("projectIdentityId") REFERENCES public.identity_values(id);

ALTER TABLE ONLY public.event_stream
    ADD CONSTRAINT event_stream_import_manifest_fkey FOREIGN KEY ("importManifestId") REFERENCES public.import_manifests(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.identity_for_events
    ADD CONSTRAINT "identity_for_event_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES public.event_stream(id);

ALTER TABLE ONLY public.identity_for_events
    ADD CONSTRAINT "identity_for_event_identityValueId_fkey" FOREIGN KEY ("identityValueId") REFERENCES public.identity_values(id);

ALTER TABLE ONLY public.models
    ADD CONSTRAINT "models_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES public.providers(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.prds
    ADD CONSTRAINT "prd_projectIdentityId_fkey" FOREIGN KEY ("projectIdentityId") REFERENCES public.identity_values(id);

ALTER TABLE ONLY public.products
    ADD CONSTRAINT products_companyid_fkey FOREIGN KEY ("companyId") REFERENCES public.companies(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_productid_fkey FOREIGN KEY ("productId") REFERENCES public.products(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.session_bindings
    ADD CONSTRAINT session_bindings_executionid_fkey FOREIGN KEY ("executionId") REFERENCES public.agent_executions(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.session_bindings
    ADD CONSTRAINT session_bindings_sourceeventid_fkey_v8 FOREIGN KEY ("sourceEventId") REFERENCES public.event_stream(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.session_bindings
    ADD CONSTRAINT session_bindings_taskid_fkey_v8 FOREIGN KEY ("taskId") REFERENCES public.tasks(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT "story_epicIdentityId_fkey" FOREIGN KEY ("epicIdentityId") REFERENCES public.identity_values(id);

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT "story_prdIdentityId_fkey" FOREIGN KEY ("prdIdentityId") REFERENCES public.identity_values(id);

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT "story_projectIdentityId_fkey" FOREIGN KEY ("projectIdentityId") REFERENCES public.identity_values(id);

ALTER TABLE ONLY public.task_dependencies
    ADD CONSTRAINT "task_dependency_dependsOnTaskId_fkey" FOREIGN KEY ("dependsOnTaskId") REFERENCES public.tasks(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.task_dependencies
    ADD CONSTRAINT "task_dependency_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES public.tasks(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.task_parallel_hints
    ADD CONSTRAINT "task_parallel_hints_parallelWithTaskId_fkey" FOREIGN KEY ("parallelWithTaskId") REFERENCES public.tasks(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.task_parallel_hints
    ADD CONSTRAINT "task_parallel_hints_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES public.tasks(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.task_state_events
    ADD CONSTRAINT "task_state_event_sourceEventId_fkey" FOREIGN KEY ("sourceEventId") REFERENCES public.event_stream(id);

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT "task_storyIdentityId_fkey" FOREIGN KEY ("storyIdentityId") REFERENCES public.identity_values(id);

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_productid_fkey FOREIGN KEY ("productId") REFERENCES public.products(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.usage_records
    ADD CONSTRAINT usage_records_executionid_fkey FOREIGN KEY ("executionId") REFERENCES public.agent_executions(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.usage_records
    ADD CONSTRAINT usage_records_modelid_fkey FOREIGN KEY ("modelId") REFERENCES public.models(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.usage_records
    ADD CONSTRAINT usage_records_sourceeventid_fkey_v8 FOREIGN KEY ("sourceEventId") REFERENCES public.event_stream(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.usage_records
    ADD CONSTRAINT usage_records_taskid_fkey_v8 FOREIGN KEY ("taskId") REFERENCES public.tasks(id) ON DELETE RESTRICT;
