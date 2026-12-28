//! Read positions are private to the owner's catalog. A revision orders
//! changes across conversations, while a turn orders reads of one agent.
use anyhow::Result;
use serde::Serialize;

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};

#[derive(Serialize)]
pub struct AgentRead {
    pub node: String,
    pub agent: String,
    pub through: i64,
    pub revision: i64,
}

pub fn advance_agent_read(
    tx: &mut dyn MetaTx,
    node: &str,
    agent: &str,
    through: i64,
) -> Result<()> {
    tx.execute(
        "INSERT INTO agent_reads (node_id, agent_id, through_turn, revision)
         VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(revision), 0) + 1 FROM agent_reads))
         ON CONFLICT(node_id, agent_id) DO UPDATE SET
             through_turn = excluded.through_turn, revision = excluded.revision
         WHERE agent_reads.through_turn < excluded.through_turn",
        sql_params!(node, agent, through),
    )?;
    Ok(())
}

pub fn agent_reads_since(r: &dyn MetaRead, after: i64, limit: i64) -> Result<Vec<AgentRead>> {
    r.query_map(
        "SELECT node_id, agent_id, through_turn, revision FROM agent_reads
         WHERE revision > ?1 ORDER BY revision LIMIT ?2",
        sql_params!(after, limit),
        |row| {
            Ok(AgentRead {
                node: row.col(0)?,
                agent: row.col(1)?,
                through: row.col(2)?,
                revision: row.col(3)?,
            })
        },
    )
}
