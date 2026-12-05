/** Exact method identity, shared by retrieval, grouped listing and source lookup.
 * Source IDs, validation state and revisions describe support, not method text.
 * Keep text and step order exact; only application-root order is immaterial.
 * Group by this complete JSON value. A digest is only an opaque display ID. */
export function experienceMethodIdentitySQL(alias = "e"): string {
	if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw Error("invalid SQL alias");
	return `jsonb_build_array(${alias}.title,${alias}.steps,${alias}.prerequisites,
 ${alias}.success_condition,${alias}.failure_condition,${alias}.auth_context,
 ${alias}.scope,${alias}.company_id,
 to_jsonb(ARRAY(SELECT DISTINCT root FROM unnest(${alias}.application_roots) root ORDER BY root)))`;
}
