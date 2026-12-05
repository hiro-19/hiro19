-- Keep exact binary-text JSON without making the JSONB read model invalid.
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS result_encoding jsonb;

-- A supervision tick must not rescan every model usage row three times.
CREATE TABLE task_llm_usage_totals (
 task_id text PRIMARY KEY,
 calls bigint NOT NULL DEFAULT 0,
 input_tokens bigint NOT NULL DEFAULT 0,
 output_tokens bigint NOT NULL DEFAULT 0,
 cache_read bigint NOT NULL DEFAULT 0,
 cache_write bigint NOT NULL DEFAULT 0
);
LOCK TABLE llm_usage IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO task_llm_usage_totals
 SELECT task_id,count(*),sum(input_tokens),sum(output_tokens),sum(cache_read),sum(cache_write)
 FROM llm_usage WHERE task_id IS NOT NULL GROUP BY task_id;

CREATE FUNCTION sync_task_llm_usage_totals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP IN('UPDATE','DELETE') AND OLD.task_id IS NOT NULL THEN
  UPDATE task_llm_usage_totals SET calls=calls-1,
   input_tokens=input_tokens-OLD.input_tokens,output_tokens=output_tokens-OLD.output_tokens,
   cache_read=cache_read-OLD.cache_read,cache_write=cache_write-OLD.cache_write
   WHERE task_id=OLD.task_id;
 END IF;
 IF TG_OP IN('INSERT','UPDATE') AND NEW.task_id IS NOT NULL THEN
  INSERT INTO task_llm_usage_totals VALUES(NEW.task_id,1,NEW.input_tokens,NEW.output_tokens,NEW.cache_read,NEW.cache_write)
  ON CONFLICT(task_id) DO UPDATE SET calls=task_llm_usage_totals.calls+1,
   input_tokens=task_llm_usage_totals.input_tokens+EXCLUDED.input_tokens,
   output_tokens=task_llm_usage_totals.output_tokens+EXCLUDED.output_tokens,
   cache_read=task_llm_usage_totals.cache_read+EXCLUDED.cache_read,
   cache_write=task_llm_usage_totals.cache_write+EXCLUDED.cache_write;
 END IF;
 RETURN NULL;
END;
$$;
CREATE TRIGGER sync_task_llm_usage_totals
 AFTER INSERT OR UPDATE OR DELETE ON llm_usage
 FOR EACH ROW EXECUTE FUNCTION sync_task_llm_usage_totals();
