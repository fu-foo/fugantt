//! Project access: the membership check every project-scoped handler shares,
//! and the queries that build the grid's payload.

use std::collections::HashMap;

use sqlx::FromRow;
use topcoat::{
    Result,
    context::Cx,
    router::{
        error::{RouterErrorExt, bad_request},
        raw_path_params,
    },
};

use crate::{
    db,
    domain::{self, GridData, TaskRow},
};

#[derive(Debug, Clone, FromRow)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub revision: i64,
    /// The current user's role: `owner`, `editor`, or `viewer`.
    pub role: String,
}

impl Project {
    /// Viewers can read the whole plan and change none of it.
    pub fn can_edit(&self) -> bool {
        self.role != "viewer"
    }

    pub fn is_owner(&self) -> bool {
        self.role == "owner"
    }
}

/// Turns a project name into the id that appears in its URL.
///
/// A UUID in the address bar tells nobody which plan they are looking at, and
/// people paste these links to each other. Japanese characters are kept: the
/// browser shows them decoded, and percent-encoding is only how they travel.
pub fn slugify(name: &str) -> String {
    let mut slug = String::new();
    let mut pending_dash = false;

    for c in name.trim().chars() {
        // ASCII punctuation either means something in a URL or means nothing to
        // a reader. Whitespace and hyphens both become the separator, so runs
        // of them collapse instead of piling up at the edges.
        let drop = c.is_control()
            || c.is_whitespace()
            || (c.is_ascii_punctuation() && c != '_')
            || "　、。・「」（）【】：；？！".contains(c);

        if drop {
            pending_dash = !slug.is_empty();
            continue;
        }

        if pending_dash {
            slug.push('-');
            pending_dash = false;
        }

        slug.extend(c.to_lowercase());
    }

    // Long enough to stay readable, short enough to paste into chat.
    slug.chars().take(60).collect()
}

/// A named segment of the current route.
pub fn path_str<'cx>(cx: &'cx Cx, name: &str) -> Result<&'cx str> {
    Ok(raw_path_params(cx)
        .iter()
        .find(|(key, _)| *key == name)
        .map(|(_, value)| value)
        .ok_or_not_found()?)
}

/// The `{project_id}` segment of the current route.
pub fn id_from_path(cx: &Cx) -> Result<&str> {
    path_str(cx, "project_id")
}

/// The project the current URL is about, if any and if the user may see it.
///
/// The layout draws the drawer for every page, so it has to work out the
/// project itself: path parameters only exist on the route that declared them.
pub async fn from_url(cx: &Cx, user_id: &str) -> Option<Project> {
    let path = topcoat::router::uri(cx).path();
    let id = path.strip_prefix("/projects/")?.split('/').next()?;

    if id.is_empty() {
        return None;
    }

    authorize(cx, user_id, &decode(id)).await.ok()
}

/// `%E8%A8%88%E7%94%BB` back to `計画`.
///
/// Ids are made from the project's name, so most of them are Japanese, and an
/// address carries them encoded. Read straight off the path, none of those
/// names matched a project — and the drawer for a project opened by its own
/// URL quietly lost its half: schedule, stats, settings, the lot.
fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;

    while at < bytes.len() {
        let pair = (at + 2 < bytes.len() && bytes[at] == b'%')
            .then(|| Some(hex(bytes[at + 1])? * 16 + hex(bytes[at + 2])?))
            .flatten();

        match pair {
            Some(byte) => {
                out.push(byte);
                at += 3;
            }
            None => {
                out.push(bytes[at]);
                at += 1;
            }
        }
    }

    // Anything that is not valid UTF-8 was not one of our ids to begin with.
    String::from_utf8(out).unwrap_or_else(|_| text.to_owned())
}

fn hex(digit: u8) -> Option<u8> {
    match digit {
        b'0'..=b'9' => Some(digit - b'0'),
        b'a'..=b'f' => Some(digit - b'a' + 10),
        b'A'..=b'F' => Some(digit - b'A' + 10),
        _ => None,
    }
}

/// Which projects a caller may see.
pub enum Reach {
    /// One project, named by a token.
    One(String),
    /// Every project: a token issued for all of them.
    Everything,
    /// Whatever this person is allowed, which is what `authorize` decides.
    Person(String),
}

/// A project, as it appears in a list.
#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct Summary {
    pub id: String,
    pub name: String,
    pub revision: i64,
}

/// One project's numbers, for looking across several at once.
#[derive(Debug, serde::Serialize)]
pub struct Numbers {
    pub id: String,
    pub name: String,
    /// Leaf tasks. Summary rows are their children added up, so counting them
    /// too would count the same work twice.
    pub tasks: usize,
    pub delayed: usize,
    pub progress: i64,
    /// Days past the plan, not counting the days spent waiting.
    pub late_days: i64,
    pub wait_days: i64,
    /// The two added together: how far the plan actually slipped.
    pub slipped: i64,
}

/// Every task in every project this person can open.
///
/// The rule is the project list's: named on the project, or a base role that
/// is not `none`. Somebody's free days are only honest about the plans the
/// person asking is allowed to see — the alternative is counting work they
/// have no business knowing about.
pub async fn tasks_everywhere(cx: &Cx, user_id: &str) -> Result<(Vec<TaskRow>, usize)> {
    let rows = sqlx::query_as::<_, TaskRow>(&format!(
        "SELECT {TASK_COLUMNS} FROM tasks WHERE project_id IN ({MINE}) ORDER BY project_id, sort_key"
    ))
    .bind(user_id)
    .fetch_all(db::pool(cx))
    .await?;

    let projects = sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM ({MINE})"))
        .bind(user_id)
        .fetch_one(db::pool(cx))
        .await?;

    Ok((rows, projects.max(0) as usize))
}

/// The projects one person may open, as a subquery.
const MINE: &str = "SELECT projects.id
       FROM projects
       JOIN users ON users.id = ?1
       LEFT JOIN project_members
         ON project_members.project_id = projects.id
        AND project_members.user_id = ?1
      WHERE project_members.role IS NOT NULL OR users.base_role <> 'none'";

/// Everyone's leave. The table is company-wide already: a day off is a fact
/// about the person, not about the plan it was noticed on.
pub async fn all_leaves(cx: &Cx) -> Result<Vec<domain::Leave>> {
    let rows = sqlx::query_as::<_, (String, String, String, String, String, String)>(
        "SELECT id, assignee, start_date, end_date, note, kind FROM leaves ORDER BY start_date",
    )
    .fetch_all(db::pool(cx))
    .await?;

    Ok(rows
        .into_iter()
        .map(|(id, assignee, start, end, note, kind)| domain::Leave {
            id,
            assignee,
            start,
            end,
            note,
            kind,
        })
        .collect())
}

/// The names to show a row for, across every project this person can open.
pub async fn assignees_everywhere(cx: &Cx, user_id: &str) -> Result<Vec<domain::Assignee>> {
    let hide = crate::open_access::hide_shared();
    let rows = sqlx::query_as::<_, (String, String, String)>(&format!(
        "SELECT names.name,
                COALESCE(assignees.color, '') AS color,
                COALESCE(assignees.background, '') AS background
           FROM (
             SELECT CASE WHEN users.display_name = '' THEN users.email ELSE users.display_name END
                    AS name
               FROM project_members
               JOIN users ON users.id = project_members.user_id
              WHERE project_members.project_id IN ({MINE}){hide}
             UNION
             SELECT TRIM(assignee) FROM tasks
              WHERE project_id IN ({MINE}) AND TRIM(assignee) <> ''
             UNION
             SELECT name FROM project_assignees WHERE project_id IN ({MINE})
           ) AS names
           LEFT JOIN assignees ON assignees.name = names.name
          ORDER BY names.name"
    ))
    .bind(user_id)
    .fetch_all(db::pool(cx))
    .await?;

    Ok(rows
        .into_iter()
        .map(|(name, color, background)| domain::Assignee {
            name,
            color,
            background,
        })
        .collect())
}

/// The projects a caller can reach, by name.
pub async fn summaries(cx: &Cx, reach: &Reach) -> Result<Vec<Summary>> {
    let rows = match reach {
        Reach::One(id) => {
            sqlx::query_as::<_, Summary>("SELECT id, name, revision FROM projects WHERE id = ?1")
                .bind(id)
                .fetch_all(db::pool(cx))
                .await?
        }
        Reach::Everything => {
            sqlx::query_as::<_, Summary>(
                "SELECT id, name, revision FROM projects ORDER BY position, name",
            )
            .fetch_all(db::pool(cx))
            .await?
        }
        // The same rule the project list page uses: named on the project, or a
        // base role that is not `none`.
        Reach::Person(user_id) => {
            sqlx::query_as::<_, Summary>(
                "SELECT projects.id, projects.name, projects.revision
                   FROM projects
                   JOIN users ON users.id = ?1
                   LEFT JOIN project_members
                     ON project_members.project_id = projects.id
                    AND project_members.user_id = ?1
                  WHERE project_members.role IS NOT NULL OR users.base_role <> 'none'
                  ORDER BY projects.position, projects.name",
            )
            .bind(user_id)
            .fetch_all(db::pool(cx))
            .await?
        }
    };

    Ok(rows)
}

/// One project's numbers, worked out the way the statistics page works them out.
pub async fn numbers(cx: &Cx, project: &Project) -> Result<Numbers> {
    let data = grid_data(cx, project).await?;
    let leaves: Vec<&domain::TaskView> = data
        .tasks
        .iter()
        .filter(|task| !task.has_children)
        .collect();

    let tasks = leaves.len();
    // Late now, by both rulers — the same count the statistics page shows.
    // Counting only the plan's would empty this out as soon as a project holds
    // mostly rows with a 納期 and no span; counting a finished 遅れた would keep
    // a plan "late" for ever over work nobody can do anything about any more.
    let delayed = leaves.iter().filter(|task| task.late_now()).count();

    let progress = if tasks == 0 {
        0
    } else {
        leaves.iter().map(|task| task.progress).sum::<i64>() / tasks as i64
    };

    // A finished task knows how late it was; one still running is late by
    // however far it has already overrun.
    let late_days: i64 = leaves
        .iter()
        .map(|task| match task.end_variance {
            Some(variance) => variance.max(0),
            None => task.overdue.max(0),
        })
        .sum();

    let wait_days: i64 = leaves.iter().map(|task| task.wait_days).sum();

    Ok(Numbers {
        id: project.id.clone(),
        name: project.name.clone(),
        tasks,
        delayed,
        progress,
        late_days,
        wait_days,
        slipped: late_days + wait_days,
    })
}

/// The name and revision of a project whose access has already been settled.
///
/// Deliberately not a `Project`: a caller that already holds a role — an access
/// token carries its own — must not have it quietly replaced by a fuller one.
pub async fn name_and_revision(cx: &Cx, project_id: &str) -> Result<Option<(String, i64)>> {
    Ok(
        sqlx::query_as::<_, (String, i64)>("SELECT name, revision FROM projects WHERE id = ?1")
            .bind(project_id)
            .fetch_optional(db::pool(cx))
            .await?,
    )
}

/// The task's parent and order key, if it is part of `project_id`.
///
/// Scoping the lookup to the project is what stops a member of one project
/// from editing a task id belonging to another.
pub async fn task_in_project(
    cx: &Cx,
    project_id: &str,
    task_id: &str,
) -> Result<(Option<String>, String)> {
    let task = sqlx::query_as::<_, (Option<String>, String)>(
        "SELECT parent_id, sort_key FROM tasks WHERE id = ?1 AND project_id = ?2",
    )
    .bind(task_id)
    .bind(project_id)
    .fetch_optional(db::pool(cx))
    .await?
    .ok_or_not_found()?;

    Ok(task)
}

/// A row and everything under it, which is what deleting one takes with it.
///
/// Asked before the delete, so the answer can name the rows that are about to
/// stop existing. The browser holds the plan as a flat list and has no other
/// way to know which of its rows went with this one.
pub async fn subtree_ids(cx: &Cx, project_id: &str, task_id: &str) -> Result<Vec<String>> {
    let ids = sqlx::query_scalar::<_, String>(
        "WITH RECURSIVE gone(id) AS (
             SELECT id FROM tasks WHERE id = ?1 AND project_id = ?2
             UNION ALL
             SELECT tasks.id FROM tasks JOIN gone ON tasks.parent_id = gone.id
         )
         SELECT id FROM gone",
    )
    .bind(task_id)
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    Ok(ids)
}

/// Whether the task has any children, and so takes its schedule from them.
pub async fn has_children(cx: &Cx, task_id: &str) -> Result<bool> {
    let (exists,) =
        sqlx::query_as::<_, (bool,)>("SELECT EXISTS(SELECT 1 FROM tasks WHERE parent_id = ?1)")
            .bind(task_id)
            .fetch_one(db::pool(cx))
            .await?;

    Ok(exists)
}

/// The sort key for a row inserted directly below `after`, among its siblings.
pub async fn sort_key_after(
    cx: &Cx,
    project_id: &str,
    parent_id: Option<&str>,
    sort_key: &str,
) -> Result<String> {
    // `IS` rather than `=` so a NULL parent matches the top level.
    let next = sqlx::query_as::<_, (String,)>(
        "SELECT sort_key
           FROM tasks
          WHERE project_id = ?1 AND parent_id IS ?2 AND sort_key > ?3
          ORDER BY sort_key
          LIMIT 1",
    )
    .bind(project_id)
    .bind(parent_id)
    .bind(sort_key)
    .fetch_optional(db::pool(cx))
    .await?;

    Ok(crate::sortkey::between(
        Some(sort_key),
        next.as_ref().map(|(key,)| key.as_str()),
    ))
}

/// The project, if `user_id` is a member of it.
///
/// A project the user cannot see answers as not-found rather than forbidden,
/// so the route never confirms that an id exists.
pub async fn authorize(cx: &Cx, user_id: &str, project_id: &str) -> Result<Project> {
    // The project's own list wins; the account's base role is what applies when
    // the project does not name the person. `none` — the setting for somebody
    // who should only see what they were invited to — means no access at all.
    let project = sqlx::query_as::<_, Project>(
        "SELECT projects.id, projects.name, projects.revision,
                COALESCE(project_members.role,
                         CASE users.base_role
                           WHEN 'admin' THEN 'owner'
                           WHEN 'editor' THEN 'editor'
                           WHEN 'viewer' THEN 'viewer'
                         END) AS role
           FROM projects
           JOIN users ON users.id = ?2
           LEFT JOIN project_members
             ON project_members.project_id = projects.id
            AND project_members.user_id = ?2
          WHERE projects.id = ?1
            AND (project_members.role IS NOT NULL OR users.base_role <> 'none')",
    )
    .bind(project_id)
    .bind(user_id)
    .fetch_optional(db::pool(cx))
    .await?
    .ok_or_not_found()?;

    Ok(project)
}

/// An unused id for a project named `name`.
///
/// The name itself is refused when taken, so a suffix here only settles the
/// rarer case of two different names slugging to the same thing.
pub async fn available_id(cx: &Cx, name: &str) -> Result<String> {
    let base = slugify(name);
    let base = if base.is_empty() {
        uuid::Uuid::new_v4().to_string()
    } else {
        base
    };

    for attempt in 1..100 {
        let candidate = if attempt == 1 {
            base.clone()
        } else {
            format!("{base}-{attempt}")
        };

        let (taken,) =
            sqlx::query_as::<_, (bool,)>("SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)")
                .bind(&candidate)
                .fetch_one(db::pool(cx))
                .await?;

        if !taken {
            return Ok(candidate);
        }
    }

    Ok(uuid::Uuid::new_v4().to_string())
}

/// A name a project may take: trimmed, not empty, and nobody else's.
///
/// `except` is the project being renamed, which may keep its own name or only
/// change its case.
async fn usable_name(cx: &Cx, name: &str, except: Option<&str>) -> Result<String> {
    let l = crate::i18n::lang(cx).await;
    let name = name.trim();

    if name.is_empty() {
        return Err(bad_request(l.t("プロジェクト名を入力してください。")).into());
    }

    let (taken,) = sqlx::query_as::<_, (bool,)>(
        "SELECT EXISTS(SELECT 1 FROM projects
                        WHERE name = ?1 COLLATE NOCASE AND id IS NOT ?2)",
    )
    .bind(name)
    .bind(except)
    .fetch_one(db::pool(cx))
    .await?;

    // Two plans under one name is two plans nobody can tell apart in a list.
    // Refusing here is clearer than quietly handing out "リリース計画-2".
    if taken {
        return Err(bad_request(l.t("その名前のプロジェクトはすでにあります。")).into());
    }

    Ok(name.to_owned())
}

/// Makes a project, owned by `owner_id`, and answers its id.
///
/// The screen and the API both make them, and a project made either way has to
/// open the same: statuses, the starting columns, one empty row.
pub async fn create(cx: &Cx, name: &str, owner_id: &str) -> Result<String> {
    let name = usable_name(cx, name, None).await?;
    let id = available_id(cx, &name).await?;
    let statuses = default_statuses(cx).await?;
    let now = db::now();
    let mut tx = db::pool(cx).begin().await?;

    // A new plan goes to the end of the list, where whoever made it will look.
    sqlx::query(
        "INSERT INTO projects (id, name, owner_id, created_at, updated_at, position)
         VALUES (?1, ?2, ?3, ?4, ?4, (SELECT COALESCE(MAX(position), -1) + 1 FROM projects))",
    )
    .bind(&id)
    .bind(&name)
    .bind(owner_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;

    // The owner is a member too, so membership alone answers "may I see this?".
    sqlx::query("INSERT INTO project_members (project_id, user_id, role) VALUES (?1, ?2, 'owner')")
        .bind(&id)
        .bind(owner_id)
        .execute(&mut *tx)
        .await?;

    // The statuses come across as a copy. From here the project owns them, and
    // a later change to the installation's list leaves this plan alone.
    for (position, status) in statuses.iter().enumerate() {
        sqlx::query(
            "INSERT INTO project_statuses (project_id, position, name, color, percent)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .bind(&id)
        .bind(position as i64)
        .bind(&status.name)
        .bind(&status.color)
        .bind(status.percent)
        .execute(&mut *tx)
        .await?;
    }

    // 進捗 follows ステータス from the start: 完了 that leaves the bar at 0% is
    // the first thing anybody trips over, and the statuses above already say
    // what each one means. A team that would rather type percentages switches
    // it off in the settings — which is also why only a new project gets this,
    // and one that never chose keeps entering them by hand.
    sqlx::query(
        "INSERT INTO project_settings (project_id, key, value) VALUES (?1, 'progress_mode', 'status')",
    )
    .bind(&id)
    .execute(&mut *tx)
    .await?;

    // The columns a new plan starts with: who, what state, late or not, and
    // the plan beside what happened — the whole point, and nothing more. What
    // is hidden here is all still on the chart (a bar's length, its variance
    // label, the hatched waits, the checkpoint marks) or in the bar's tooltip,
    // and one tick in the settings away. 実進捗 included: with progress taken
    // from the status, the number mostly writes itself, and the bar shows it.
    sqlx::query(
        "INSERT INTO project_settings (project_id, key, value) VALUES (?1, 'hidden_columns', ?2)",
    )
    .bind(&id)
    .bind("days targets actual_days progress start_variance end_variance waits")
    .execute(&mut *tx)
    .await?;

    // And what a bar says when pointed at, besides its dates: who, what state,
    // how far — so a chart read with the table dragged shut still answers.
    // 実進捗 above all, now that it is not a column.
    sqlx::query(
        "INSERT INTO project_settings (project_id, key, value) VALUES (?1, 'tooltip_columns', ?2)",
    )
    .bind(&id)
    .bind("assignee status progress")
    .execute(&mut *tx)
    .await?;

    // One empty row to start on. A plan that opens as a blank page reads as
    // something that failed to load, and the first thing anybody does here is
    // type a task name anyway.
    sqlx::query(
        "INSERT INTO tasks (id, project_id, sort_key, name, status, updated_at, updated_by)
         VALUES (?1, ?2, ?3, '', ?4, ?5, ?6)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&id)
    .bind(crate::sortkey::between(None, None))
    .bind(
        statuses
            .first()
            .map(|status| status.name.clone())
            .unwrap_or_default(),
    )
    .bind(now)
    .bind(owner_id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    Ok(id)
}

/// Gives a project a new name, and answers what it was called before.
///
/// The id stays. It is the URL, and the URL is in bookmarks, in links people
/// pasted to each other, and in whatever calls the API — a rename that broke
/// all of those would be a rename nobody dared make.
pub async fn rename(cx: &Cx, project_id: &str, name: &str) -> Result<(String, String)> {
    let name = usable_name(cx, name, Some(project_id)).await?;
    let (before, _) = name_and_revision(cx, project_id).await?.ok_or_not_found()?;

    sqlx::query("UPDATE projects SET name = ?2 WHERE id = ?1")
        .bind(project_id)
        .bind(&name)
        .execute(db::pool(cx))
        .await?;

    Ok((before, name))
}

/// Deletes a project and everything in it, and answers what it was called.
///
/// Tasks, history, settings, tokens: every table that hangs from a project
/// cascades, so one row going takes the plan with it. There is no undo.
pub async fn remove(cx: &Cx, project_id: &str) -> Result<String> {
    let (name, _) = name_and_revision(cx, project_id).await?.ok_or_not_found()?;

    sqlx::query("DELETE FROM projects WHERE id = ?1")
        .bind(project_id)
        .execute(db::pool(cx))
        .await?;

    Ok(name)
}

/// Every project's id, in list order.
async fn order(cx: &Cx) -> Result<Vec<String>> {
    Ok(
        sqlx::query_scalar::<_, String>("SELECT id FROM projects ORDER BY position, name")
            .fetch_all(db::pool(cx))
            .await?,
    )
}

/// Puts the projects in this order.
///
/// The ones named go first, as named; the rest follow in the order they were
/// already in. So moving one plan to the top takes a list of one, and an id
/// that is not a project is passed over rather than refused.
pub async fn reorder(cx: &Cx, ids: &[String]) -> Result<()> {
    let current = order(cx).await?;

    let mut wanted: Vec<&String> = Vec::new();
    for id in ids {
        if current.contains(id) && !wanted.contains(&id) {
            wanted.push(id);
        }
    }
    for id in &current {
        if !wanted.contains(&id) {
            wanted.push(id);
        }
    }

    let mut tx = db::pool(cx).begin().await?;
    for (position, id) in wanted.iter().enumerate() {
        sqlx::query("UPDATE projects SET position = ?2 WHERE id = ?1")
            .bind(id)
            .bind(position as i64)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;

    Ok(())
}

/// Swaps a project with its neighbour in the list.
pub async fn move_in_list(cx: &Cx, project_id: &str, up: bool) -> Result<()> {
    let mut ids = order(cx).await?;
    let Some(at) = ids.iter().position(|id| id == project_id) else {
        return Ok(());
    };

    let to = if up {
        at.checked_sub(1)
    } else {
        (at + 1 < ids.len()).then_some(at + 1)
    };

    if let Some(to) = to {
        ids.swap(at, to);
        reorder(cx, &ids).await?;
    }

    Ok(())
}

/// Re-reads a project, picking up a revision a write just bumped.
pub async fn reload(cx: &Cx, project_id: &str, role: &str) -> Result<Project> {
    let project = sqlx::query_as::<_, Project>(
        "SELECT id, name, revision, ?2 AS role FROM projects WHERE id = ?1",
    )
    .bind(project_id)
    .bind(role)
    .fetch_optional(db::pool(cx))
    .await?
    .ok_or_not_found()?;

    Ok(project)
}

/// The columns a row is worked out from. One list, so the two ways of reading
/// rows cannot drift apart.
const TASK_COLUMNS: &str = "id, parent_id, sort_key, name, start_date, end_date,
     due, actual_start, actual_end, progress, tags,
     status, assignee, note, waits, targets, color, background";

/// Everything the grid needs to draw the project once.
pub async fn grid_data(cx: &Cx, project: &Project) -> Result<GridData> {
    let rows = sqlx::query_as::<_, TaskRow>(&format!(
        "SELECT {TASK_COLUMNS} FROM tasks WHERE project_id = ?1 ORDER BY sort_key"
    ))
    .bind(&project.id)
    .fetch_all(db::pool(cx))
    .await?;

    assemble(cx, project, rows, None).await
}

/// The plan as far as one write needed it.
///
/// A row's numbers come from its own subtree and the project's calendar —
/// never from a row beside it. So a write only has to read the summary row it
/// ultimately hangs from, and everything under that: on a flat plan of ten
/// thousand rows, one row instead of ten thousand. Reading them all was the
/// whole cost of a keystroke (63ms of 76ms at ten thousand), and none of it
/// was arithmetic.
///
/// The chart's window is the one thing that really is about every row, so it
/// is asked for as two numbers rather than read out of the rows.
pub async fn patch_data(
    cx: &Cx,
    project: &Project,
    around: Option<&str>,
) -> Result<(GridData, usize)> {
    let rows = match around {
        Some(task_id) => subtree_around(cx, &project.id, task_id).await?,
        None => Vec::new(),
    };

    let (window, total) =
        tokio::try_join!(chart_window(cx, &project.id), count_tasks(cx, &project.id))?;
    let data = assemble(cx, project, rows, Some(window)).await?;

    Ok((data, total))
}

/// The root of the tree a task sits in, and every row under that root.
///
/// Ordered by sort key, the way the whole-plan read is, so the rows come out
/// of it in the same shape and the numbers land the same.
async fn subtree_around(cx: &Cx, project_id: &str, task_id: &str) -> Result<Vec<TaskRow>> {
    let rows = sqlx::query_as::<_, TaskRow>(&format!(
        "WITH RECURSIVE up(id, parent_id) AS (
             SELECT id, parent_id FROM tasks WHERE id = ?1 AND project_id = ?2
             UNION ALL
             SELECT tasks.id, tasks.parent_id FROM tasks JOIN up ON tasks.id = up.parent_id
         ),
         down(id) AS (
             SELECT id FROM up WHERE parent_id IS NULL
             UNION ALL
             SELECT tasks.id FROM tasks JOIN down ON tasks.parent_id = down.id
         )
         SELECT {TASK_COLUMNS} FROM tasks
          WHERE id IN (SELECT id FROM down)
          ORDER BY sort_key"
    ))
    .bind(task_id)
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    Ok(rows)
}

/// The first and last day anything in the plan touches.
///
/// Only rows with no children: a summary row's dates are its children's, and
/// its own stored dates are whatever they were before it became a summary.
/// Reading those too would put the chart's edge somewhere no bar reaches.
async fn chart_window(cx: &Cx, project_id: &str) -> Result<(Option<String>, Option<String>)> {
    type Ends = (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );

    let ends = sqlx::query_as::<_, Ends>(
        // 納期 is asked for at both ends. A row whose only date is a 納期 — and
        // most rows in a real plan turned out to be exactly that — would
        // otherwise fall outside the window and draw nothing at all. Folded in
        // Rust rather than with SQLite's two-argument `max`, which answers NULL
        // as soon as either side is NULL: one plan with no 納期 in it would
        // take the actual dates out of the window with it.
        "SELECT MIN(start_date), MIN(actual_start), MIN(due),
                MAX(end_date), MAX(actual_end), MAX(due)
           FROM tasks
          WHERE project_id = ?1
            AND id NOT IN (SELECT parent_id FROM tasks WHERE parent_id IS NOT NULL)",
    )
    .bind(project_id)
    .fetch_one(db::pool(cx))
    .await?;

    let first = [ends.0, ends.1, ends.2].into_iter().flatten().min();
    let last = [ends.3, ends.4, ends.5].into_iter().flatten().max();

    Ok((first, last))
}

/// The row a task follows on screen, or `None` when it is the very first.
///
/// The browser holds the plan as one flat list, so a new row has to be told
/// which row it lands behind. That is the previous sibling's last descendant —
/// a row goes after everything under the row above it — or, when there is no
/// sibling above, the parent it was just put into.
///
/// Walked one step at a time down the last child. That is as deep as the
/// outline goes, never as long as the plan.
pub async fn preceding_row(cx: &Cx, project_id: &str, task_id: &str) -> Result<Option<String>> {
    let (parent, sort_key) = task_in_project(cx, project_id, task_id).await?;

    let sibling = sqlx::query_scalar::<_, String>(
        "SELECT id FROM tasks
          WHERE project_id = ?1 AND parent_id IS ?2 AND sort_key < ?3
          ORDER BY sort_key DESC
          LIMIT 1",
    )
    .bind(project_id)
    .bind(&parent)
    .bind(&sort_key)
    .fetch_optional(db::pool(cx))
    .await?;

    let Some(mut behind) = sibling else {
        return Ok(parent);
    };

    loop {
        let last = sqlx::query_scalar::<_, String>(
            "SELECT id FROM tasks WHERE parent_id = ?1 ORDER BY sort_key DESC LIMIT 1",
        )
        .bind(&behind)
        .fetch_optional(db::pool(cx))
        .await?;

        match last {
            Some(deeper) => behind = deeper,
            None => return Ok(Some(behind)),
        }
    }
}

async fn count_tasks(cx: &Cx, project_id: &str) -> Result<usize> {
    let total = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM tasks WHERE project_id = ?1")
        .bind(project_id)
        .fetch_one(db::pool(cx))
        .await?;

    Ok(total.max(0) as usize)
}

/// The settings around a set of rows, and the table they make together.
async fn assemble(
    cx: &Cx,
    project: &Project,
    rows: Vec<TaskRow>,
    window: Option<(Option<String>, Option<String>)>,
) -> Result<GridData> {
    // "Late" is a question about the user's calendar day, so it follows the
    // server's local zone rather than UTC.
    let today = crate::clock::today();

    let holidays = holidays(cx, &project.id).await?;
    let leaves = leaves(cx, &project.id).await?;
    let assignees = assignees(cx, &project.id).await?;
    let statuses = statuses(cx, &project.id).await?;
    let theme = domain::Theme::from_settings(&settings(cx, &project.id).await?);
    let fields = fields(cx, &project.id).await?;
    let values = field_values(cx, &project.id).await?;
    let stored = settings(cx, &project.id).await?;

    let hidden: Vec<String> = stored
        .get("hidden_columns")
        .map(|value| value.split_whitespace().map(ToOwned::to_owned).collect())
        .unwrap_or_default();

    let mut data = domain::build(
        &project.id,
        project.revision,
        today,
        rows,
        domain::Settings {
            holidays,
            leaves,
            assignees,
            statuses,
            fiscal_year_start: stored
                .get("fiscal_year_start")
                .and_then(|value| value.parse().ok())
                .filter(|month| (1..=12).contains(month))
                .unwrap_or(4),
            japanese_era: stored.get("japanese_era").is_some_and(|value| value == "1"),
            // Shown by default: a quarter is read together with the business
            // year, so hiding it is the deliberate choice.
            quarters: stored.get("quarters").is_none_or(|value| value == "1"),
            eras: crate::app_settings::parse_eras(&crate::app_settings::eras_text(cx).await),
            day_width: stored
                .get("day_width")
                .and_then(|value| value.parse().ok())
                .filter(|width| (8..=48).contains(width))
                .unwrap_or(26),
            theme,
            fields,
            values,
            hidden_columns: hidden,
            counting: counting(&stored),
            // Filled in below, once the project's own fields are known.
            column_order: stored
                .get("column_order")
                .map(|value| value.split_whitespace().map(ToOwned::to_owned).collect())
                .unwrap_or_default(),
            tooltip_columns: stored
                .get("tooltip_columns")
                .map(|value| value.split_whitespace().map(ToOwned::to_owned).collect())
                .unwrap_or_default(),
            column_widths: column_widths(&stored),
            // The task name alone by default: it is the one column that says
            // which row you are looking at.
            frozen_columns: stored
                .get("frozen_columns")
                .and_then(|value| value.parse().ok())
                .filter(|count| *count <= 8)
                .unwrap_or(1),
            can_edit: project.can_edit(),
        },
    );

    // The wording differs per reader, so the language goes on after the table
    // has been built.
    data.language = crate::i18n::lang(cx).await.code().to_owned();

    // Resolved here, so the grid, the settings page and the workbook all read
    // the same order — including where a column the stored order never heard of
    // belongs. Two answers to "which column comes second" is one too many.
    data.column_order = column_order(&data);

    data.filter_sets = filter_sets(cx, &project.id).await?;

    // A patch read one subtree, so the rows it holds cannot say where the chart
    // ends. That answer came as two dates, and is padded the same way the whole
    // read pads it — the same function, so the window cannot come out different
    // depending on which way the plan was read.
    if let Some((first, last)) = window {
        let (start, end) = domain::window(today, first.as_deref(), last.as_deref());
        data.range_start = start;
        data.range_end = end;
    }

    Ok(data)
}

/// The saved filters this person can use: everybody's, then their own.
///
/// Somebody else's private view is noise on a screen, so it is not fetched at
/// all rather than fetched and hidden.
pub async fn filter_sets(cx: &Cx, project_id: &str) -> Result<Vec<crate::domain::FilterSet>> {
    let user = crate::auth::current_user(cx).await?;
    let me = user.map(|user| user.id).unwrap_or_default();

    let sets = sqlx::query_as::<_, crate::domain::FilterSet>(
        "SELECT id, name, conditions, user_id IS NULL AS shared
           FROM filter_sets
          WHERE project_id = ?1 AND (user_id IS NULL OR user_id = ?2)
          ORDER BY user_id IS NULL DESC, name",
    )
    .bind(project_id)
    .bind(&me)
    .fetch_all(db::pool(cx))
    .await?;

    Ok(sets)
}

/// The sort key that appends a row after every existing one in the project.
pub async fn next_sort_key(cx: &Cx, project_id: &str) -> Result<String> {
    let last = sqlx::query_as::<_, (String,)>(
        "SELECT sort_key FROM tasks WHERE project_id = ?1 ORDER BY sort_key DESC LIMIT 1",
    )
    .bind(project_id)
    .fetch_optional(db::pool(cx))
    .await?;

    Ok(crate::sortkey::between(
        last.as_ref().map(|(key,)| key.as_str()),
        None,
    ))
}

pub use fu_gantt_core::wire::Move;

/// Moves a row through the outline.
///
/// Returns `None` when the row moved, or the reason it could not. Refusing in
/// silence was the original design and it was wrong: "nothing happened" is
/// indistinguishable from "broken" when the rule — a row becomes a child of its
/// previous *sibling*, not of whatever is drawn above it — is not obvious.
pub async fn move_task(
    cx: &Cx,
    project_id: &str,
    task_id: &str,
    action: Move,
) -> Result<Option<&'static str>> {
    let (parent_id, _) = task_in_project(cx, project_id, task_id).await?;
    let siblings = siblings(cx, project_id, parent_id.as_deref()).await?;

    let index = siblings
        .iter()
        .position(|(id, _)| id == task_id)
        .ok_or_not_found()?;

    let key = |i: usize| siblings.get(i).map(|(_, key)| key.as_str());

    match action {
        Move::Indent => {
            // The new parent is the row above, which cannot be a descendant of
            // this one, so the tree stays a tree.
            let Some((new_parent, _)) = index.checked_sub(1).and_then(|i| siblings.get(i)) else {
                return Ok(Some(
                    "同じ階層で1つ上の行がないため、子タスクにできません。",
                ));
            };

            let last = last_child_key(cx, project_id, new_parent).await?;
            let sort_key = crate::sortkey::between(last.as_deref(), None);

            reparent(cx, task_id, Some(new_parent), &sort_key).await?;
        }
        Move::Outdent => {
            let Some(parent) = parent_id else {
                return Ok(Some("すでに最上位の行です。"));
            };

            let (grandparent, parent_key) = task_in_project(cx, project_id, &parent).await?;
            let sort_key =
                sort_key_after(cx, project_id, grandparent.as_deref(), &parent_key).await?;

            reparent(cx, task_id, grandparent.as_deref(), &sort_key).await?;
        }
        Move::Up => {
            let Some(previous) = key(index.wrapping_sub(1)) else {
                return Ok(Some("すでに同じ階層の先頭です。"));
            };

            // Land between the row two above and the one directly above.
            let sort_key = crate::sortkey::between(key(index.wrapping_sub(2)), Some(previous));

            resort(cx, task_id, &sort_key).await?;
        }
        Move::Down => {
            let Some(next) = key(index + 1) else {
                return Ok(Some("すでに同じ階層の末尾です。"));
            };

            let sort_key = crate::sortkey::between(Some(next), key(index + 2));

            resort(cx, task_id, &sort_key).await?;
        }
    }

    Ok(None)
}

/// Moves a row to an exact place: under `parent`, directly after `after`.
///
/// `after` of `None` means first among those children. This is what dragging
/// needs — the relative moves cannot express "between these two rows".
pub async fn place_task(
    cx: &Cx,
    project_id: &str,
    task_id: &str,
    parent: Option<&str>,
    after: Option<&str>,
) -> Result<Option<&'static str>> {
    if parent == Some(task_id) {
        return Ok(Some("自分自身の中には入れられません。"));
    }

    // A row dropped inside its own subtree would cut that subtree loose from
    // the tree entirely, and it would never be seen again.
    if let Some(parent) = parent
        && is_descendant(cx, project_id, parent, task_id).await?
    {
        return Ok(Some("自分の子タスクの中には入れられません。"));
    }

    let siblings = siblings(cx, project_id, parent).await?;

    let previous = match after {
        Some(after) => {
            let position = siblings.iter().position(|(id, _)| id == after);
            let Some(position) = position else {
                return Ok(Some("移動先が見つかりません。"));
            };
            Some(siblings[position].1.clone())
        }
        None => None,
    };

    // The row after the drop point, skipping the dragged row itself: leaving it
    // in would place the new key on the wrong side of where it already sits.
    let next = siblings
        .iter()
        .find(|(id, key)| {
            id != task_id
                && previous
                    .as_deref()
                    .is_none_or(|previous| key.as_str() > previous)
        })
        .map(|(_, key)| key.clone());

    let sort_key = crate::sortkey::between(previous.as_deref(), next.as_deref());

    reparent(cx, task_id, parent, &sort_key).await?;

    Ok(None)
}

/// Whether `candidate` sits inside `ancestor`'s subtree.
async fn is_descendant(cx: &Cx, project_id: &str, candidate: &str, ancestor: &str) -> Result<bool> {
    let mut current = candidate.to_owned();

    // The tree is shallow in practice, and walking up is bounded by its depth.
    for _ in 0..64 {
        let (parent, _) = task_in_project(cx, project_id, &current).await?;

        let Some(parent) = parent else {
            return Ok(false);
        };
        if parent == ancestor {
            return Ok(true);
        }

        current = parent;
    }

    Ok(false)
}

/// The rows sharing a parent, in order.
pub(crate) async fn siblings(
    cx: &Cx,
    project_id: &str,
    parent_id: Option<&str>,
) -> Result<Vec<(String, String)>> {
    let rows = sqlx::query_as::<_, (String, String)>(
        "SELECT id, sort_key
           FROM tasks
          WHERE project_id = ?1 AND parent_id IS ?2
          ORDER BY sort_key",
    )
    .bind(project_id)
    .bind(parent_id)
    .fetch_all(db::pool(cx))
    .await?;

    Ok(rows)
}

async fn last_child_key(cx: &Cx, project_id: &str, parent_id: &str) -> Result<Option<String>> {
    let row = sqlx::query_as::<_, (String,)>(
        "SELECT sort_key
           FROM tasks
          WHERE project_id = ?1 AND parent_id = ?2
          ORDER BY sort_key DESC
          LIMIT 1",
    )
    .bind(project_id)
    .bind(parent_id)
    .fetch_optional(db::pool(cx))
    .await?;

    Ok(row.map(|(key,)| key))
}

async fn reparent(cx: &Cx, task_id: &str, parent_id: Option<&str>, sort_key: &str) -> Result<()> {
    sqlx::query("UPDATE tasks SET parent_id = ?1, sort_key = ?2, updated_at = ?3 WHERE id = ?4")
        .bind(parent_id)
        .bind(sort_key)
        .bind(db::now())
        .bind(task_id)
        .execute(db::pool(cx))
        .await?;

    Ok(())
}

async fn resort(cx: &Cx, task_id: &str, sort_key: &str) -> Result<()> {
    sqlx::query("UPDATE tasks SET sort_key = ?1, updated_at = ?2 WHERE id = ?3")
        .bind(sort_key)
        .bind(db::now())
        .bind(task_id)
        .execute(db::pool(cx))
        .await?;

    Ok(())
}

/// Records a change to the project, so clients can tell they are behind.
pub async fn bump_revision(cx: &Cx, project_id: &str) -> Result<()> {
    sqlx::query("UPDATE projects SET revision = revision + 1, updated_at = ?2 WHERE id = ?1")
        .bind(project_id)
        .bind(db::now())
        .execute(db::pool(cx))
        .await?;

    Ok(())
}

/// The project's holidays, in date order, with the names to show on hover.
///
/// Holidays are the company's calendar, so the list itself is installation-wide
/// and a project holds only its difference: days off this workplace alone takes
/// (`add`), and shared holidays it works through (`skip`).
pub async fn holidays(cx: &Cx, project_id: &str) -> Result<Vec<domain::Holiday>> {
    let global = sqlx::query_as::<_, (String, String)>("SELECT date, name FROM app_holidays")
        .fetch_all(db::pool(cx))
        .await?;

    let own = sqlx::query_as::<_, (String, String, String)>(
        "SELECT date, name, kind FROM project_holidays WHERE project_id = ?1",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    // A map keyed by date: the project's own entry wins over the shared one, and
    // ordering falls out of the key.
    let mut days: std::collections::BTreeMap<String, String> = global.into_iter().collect();

    for (date, name, kind) in own {
        if kind == "skip" {
            days.remove(&date);
        } else {
            days.insert(date, name);
        }
    }

    Ok(days
        .into_iter()
        .map(|(date, name)| domain::Holiday { date, name })
        .collect())
}

/// The shared holidays. This is the list the settings page edits.
pub async fn app_holidays(cx: &Cx) -> Result<Vec<domain::Holiday>> {
    let rows =
        sqlx::query_as::<_, (String, String)>("SELECT date, name FROM app_holidays ORDER BY date")
            .fetch_all(db::pool(cx))
            .await?;

    Ok(rows
        .into_iter()
        .map(|(date, name)| domain::Holiday { date, name })
        .collect())
}

/// The installation-wide assignee list: names and colours, nothing else.
pub async fn assignee_master(cx: &Cx) -> Result<Vec<domain::Assignee>> {
    let rows = sqlx::query_as::<_, (String, String, String)>(
        "SELECT name, color, background FROM assignees ORDER BY name",
    )
    .fetch_all(db::pool(cx))
    .await?;

    Ok(rows
        .into_iter()
        .map(|(name, color, background)| domain::Assignee {
            name,
            color,
            background,
        })
        .collect())
}

/// Tells every open screen that it is behind, after an installation-wide change.
///
/// Holidays and colours change how every project looks, so bumping one project's
/// revision is not enough.
pub async fn bump_everything(cx: &Cx) -> Result<()> {
    sqlx::query("UPDATE projects SET revision = revision + 1, updated_at = ?1")
        .bind(db::now())
        .execute(db::pool(cx))
        .await?;

    Ok(())
}

/// Only this project's own difference. The settings page shows it beside the
/// shared days.
pub async fn holiday_diff(cx: &Cx, project_id: &str) -> Result<Vec<(String, String, String)>> {
    Ok(sqlx::query_as::<_, (String, String, String)>(
        "SELECT date, name, kind FROM project_holidays WHERE project_id = ?1 ORDER BY date",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?)
}

/// Puts a whole document back: settings, master lists, calendar, and plan.
///
/// One transaction — a half-restored project is worse than none — and only the
/// sections the file carries. A file with just tasks still works, and leaves the
/// project's settings where they were.
pub async fn import_project(
    cx: &Cx,
    project_id: &str,
    user_id: &str,
    document: &crate::interop::json::Document,
) -> Result<()> {
    let mut tx = db::pool(cx).begin().await?;

    if let Some(settings) = &document.settings {
        sqlx::query("DELETE FROM project_settings WHERE project_id = ?1")
            .bind(project_id)
            .execute(&mut *tx)
            .await?;

        for (key, value) in settings {
            sqlx::query(
                "INSERT INTO project_settings (project_id, key, value) VALUES (?1, ?2, ?3)",
            )
            .bind(project_id)
            .bind(key)
            .bind(value)
            .execute(&mut *tx)
            .await?;
        }
    }

    if let Some(statuses) = &document.statuses {
        sqlx::query("DELETE FROM project_statuses WHERE project_id = ?1")
            .bind(project_id)
            .execute(&mut *tx)
            .await?;

        for (position, status) in statuses.iter().enumerate() {
            sqlx::query(
                "INSERT INTO project_statuses (project_id, position, name, color, percent)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .bind(project_id)
            .bind(position as i64)
            .bind(&status.name)
            .bind(domain::clean_colour(&status.color))
            .bind(status.percent)
            .execute(&mut *tx)
            .await?;
        }
    }

    if let Some(assignees) = &document.assignees {
        sqlx::query("DELETE FROM project_assignees WHERE project_id = ?1")
            .bind(project_id)
            .execute(&mut *tx)
            .await?;
        // The file lists people in the plan's order, so that order comes back
        // with them.
        sqlx::query("DELETE FROM project_assignee_order WHERE project_id = ?1")
            .bind(project_id)
            .execute(&mut *tx)
            .await?;

        for (position, person) in assignees.iter().enumerate() {
            sqlx::query("INSERT INTO project_assignees (project_id, name) VALUES (?1, ?2)")
                .bind(project_id)
                .bind(&person.name)
                .execute(&mut *tx)
                .await?;
            sqlx::query(
                "INSERT INTO project_assignee_order (project_id, name, position) VALUES (?1, ?2, ?3)
                 ON CONFLICT (project_id, name) DO UPDATE SET position = excluded.position",
            )
            .bind(project_id)
            .bind(&person.name)
            .bind(i64::try_from(position).unwrap_or(i64::MAX))
            .execute(&mut *tx)
            .await?;

            // Colour belongs to the shared list. A colour from an imported file
            // is applied only to someone who has none yet, so one import cannot
            // repaint a person other projects already rely on.
            sqlx::query(
                "INSERT INTO assignees (name, color, background) VALUES (?1, ?2, ?3)
                 ON CONFLICT (name) DO UPDATE
                    SET color = CASE WHEN assignees.color = '' THEN excluded.color
                                     ELSE assignees.color END,
                        background = CASE WHEN assignees.background = '' THEN excluded.background
                                          ELSE assignees.background END",
            )
            .bind(&person.name)
            .bind(domain::clean_colour(&person.color))
            .bind(domain::clean_colour(&person.background))
            .execute(&mut *tx)
            .await?;
        }
    }

    if let Some(holidays) = &document.holidays {
        sqlx::query("DELETE FROM project_holidays WHERE project_id = ?1")
            .bind(project_id)
            .execute(&mut *tx)
            .await?;

        for holiday in holidays {
            sqlx::query(
                "INSERT INTO project_holidays (project_id, date, name, kind)
                 VALUES (?1, ?2, ?3, 'add')
                 ON CONFLICT (project_id, date) DO NOTHING",
            )
            .bind(project_id)
            .bind(&holiday.date)
            .bind(&holiday.name)
            .execute(&mut *tx)
            .await?;
        }
    }

    if let Some(leaves) = &document.leaves {
        // Leave is installation-wide, so an import may drop only duplicates of
        // what it carries. Other people's plans are not collateral.
        for leave in leaves {
            sqlx::query(
                "INSERT INTO leaves (id, assignee, start_date, end_date, note, kind, created_at)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
                  WHERE NOT EXISTS (
                    SELECT 1 FROM leaves
                     WHERE assignee = ?2 AND start_date = ?3 AND end_date = ?4 AND kind = ?6
                  )",
            )
            .bind(uuid::Uuid::new_v4().to_string())
            .bind(&leave.assignee)
            .bind(&leave.start)
            .bind(&leave.end)
            .bind(&leave.note)
            .bind(&leave.kind)
            .bind(db::now())
            .execute(&mut *tx)
            .await?;
        }
    }

    // Fields are rebuilt from scratch, so their ids change. Task values arrive
    // keyed by label, which is the only name that means anything in another
    // installation, and are matched up through this.
    let mut by_label: HashMap<String, String> = HashMap::new();

    if let Some(fields) = &document.fields {
        sqlx::query("DELETE FROM project_fields WHERE project_id = ?1")
            .bind(project_id)
            .execute(&mut *tx)
            .await?;

        let mut key = String::new();

        for field in fields {
            let id = uuid::Uuid::new_v4().to_string();
            key = crate::sortkey::between(Some(&key), None);

            sqlx::query(
                "INSERT INTO project_fields (id, project_id, label, kind, sort_key)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .bind(&id)
            .bind(project_id)
            .bind(&field.label)
            .bind(&field.kind)
            .bind(&key)
            .execute(&mut *tx)
            .await?;

            let mut option_key = String::new();
            for option in &field.options {
                option_key = crate::sortkey::between(Some(&option_key), None);

                sqlx::query(
                    "INSERT INTO project_field_options
                         (field_id, value, sort_key, color, background)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT (field_id, value) DO NOTHING",
                )
                .bind(&id)
                .bind(&option.value)
                .bind(&option_key)
                .bind(domain::clean_colour(&option.color))
                .bind(domain::clean_colour(&option.background))
                .execute(&mut *tx)
                .await?;
            }

            by_label.insert(field.label.clone(), id);
        }
    } else {
        // Without a fields section the columns stay as they are, and the values
        // arriving with the tasks are matched to them by label.
        let existing = sqlx::query_as::<_, (String, String)>(
            "SELECT id, label FROM project_fields WHERE project_id = ?1",
        )
        .bind(project_id)
        .fetch_all(&mut *tx)
        .await?;

        by_label.extend(existing.into_iter().map(|(id, label)| (label, id)));
    }

    // Rows the project already has. A file that carries their ids edits them in
    // place; without this every import would hand back a project of new rows,
    // and a second round trip could never say "this one, not that one".
    let existing: std::collections::HashSet<String> =
        sqlx::query_as::<_, (String,)>("SELECT id FROM tasks WHERE project_id = ?1")
            .bind(project_id)
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .map(|(id,)| id)
            .collect();

    // The id of the row at each depth, so the next deeper row knows its parent.
    let mut ancestors: Vec<String> = Vec::new();
    let mut sort_key = String::new();
    let mut kept: std::collections::HashSet<String> = std::collections::HashSet::new();

    for task in &document.tasks {
        // An id the project knows names a row to update. Anything else — no id,
        // or one from somewhere else — is a new row.
        let known = existing.contains(&task.id);
        let id = if known {
            task.id.clone()
        } else {
            uuid::Uuid::new_v4().to_string()
        };

        ancestors.truncate(task.depth);
        let parent = ancestors.last().cloned();

        // Siblings at different depths never share a key, so one running
        // sequence is enough to keep the file's order.
        sort_key = crate::sortkey::between(Some(&sort_key), None);

        if known {
            sqlx::query(
                "UPDATE tasks
                    SET parent_id = ?3, sort_key = ?4, name = ?5,
                        start_date = ?6, end_date = ?7, actual_start = ?8, actual_end = ?9,
                        progress = ?10, status = ?11, assignee = ?12, note = ?13, waits = ?14,
                        targets = ?15, color = ?16, background = ?17,
                        updated_at = ?18, updated_by = ?19, due = ?20
                  WHERE id = ?1 AND project_id = ?2",
            )
        } else {
            sqlx::query(
                "INSERT INTO tasks (id, project_id, parent_id, sort_key, name,
                                    start_date, end_date, actual_start, actual_end,
                                    progress, status, assignee, note, waits, targets,
                                    color, background, updated_at, updated_by, due)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                         ?16, ?17, ?18, ?19, ?20)",
            )
        }
        .bind(&id)
        .bind(project_id)
        .bind(&parent)
        .bind(&sort_key)
        .bind(&task.name)
        .bind(&task.start)
        .bind(&task.end)
        .bind(&task.actual_start)
        .bind(&task.actual_end)
        .bind(task.progress)
        .bind(&task.status)
        .bind(&task.assignee)
        .bind(&task.note)
        .bind(task.waits.join("\n"))
        .bind(task.targets.join("\n"))
        .bind(domain::clean_colour(&task.color))
        .bind(domain::clean_colour(&task.background))
        .bind(db::now())
        // An empty author is an access token rather than a person: the column
        // points at an account, and inventing one would put a name on work
        // nobody did.
        .bind((!user_id.is_empty()).then_some(user_id))
        .bind(&task.due)
        .execute(&mut *tx)
        .await?;

        kept.insert(id.clone());

        // The values arrive whole, so the old ones go first — otherwise a value
        // the file dropped would survive the import it was dropped in.
        sqlx::query("DELETE FROM task_field_values WHERE task_id = ?1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;

        for (label, value) in &task.fields {
            let Some(field_id) = by_label.get(label) else {
                continue;
            };

            sqlx::query(
                "INSERT INTO task_field_values (task_id, field_id, value)
                 VALUES (?1, ?2, ?3)",
            )
            .bind(&id)
            .bind(field_id)
            .bind(value)
            .execute(&mut *tx)
            .await?;
        }

        ancestors.push(id);
    }

    // Whatever the file did not mention is gone from it on purpose.
    for id in existing.difference(&kept) {
        sqlx::query("DELETE FROM tasks WHERE id = ?1 AND project_id = ?2")
            .bind(id)
            .bind(project_id)
            .execute(&mut *tx)
            .await?;
    }

    sqlx::query("UPDATE projects SET revision = revision + 1, updated_at = ?2 WHERE id = ?1")
        .bind(project_id)
        .bind(db::now())
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;

    Ok(())
}

/// What the JSON export needs that the grid's data does not carry.
pub async fn export_extras(cx: &Cx, project_id: &str) -> Result<crate::interop::json::Extras> {
    let settings = sqlx::query_as::<_, (String, String)>(
        "SELECT key, value FROM project_settings WHERE project_id = ?1 ORDER BY key",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?
    .into_iter()
    .collect();

    // The list belongs to the project, the colours to the installation. The file
    // carries both — pull everything out and you can take everything with you —
    // so it looks the same on an installation that has no shared list yet.
    let assignees = sqlx::query_as::<_, (String, String, String)>(
        "SELECT project_assignees.name,
                COALESCE(assignees.color, ''),
                COALESCE(assignees.background, '')
           FROM project_assignees
           LEFT JOIN assignees ON assignees.name = project_assignees.name
           LEFT JOIN project_assignee_order AS ordered
                  ON ordered.project_id = ?1 AND ordered.name = project_assignees.name
          WHERE project_assignees.project_id = ?1
          ORDER BY ordered.position IS NULL, ordered.position, project_assignees.name",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?
    .into_iter()
    .map(|(name, color, background)| crate::interop::json::Assignee {
        name,
        color,
        background,
    })
    .collect();

    Ok(crate::interop::json::Extras {
        settings,
        assignees,
    })
}

/// Every column this project has, in the order it shows them.
///
/// Built-ins first in their declared order, then the project's own; anything the
/// stored order does not mention keeps its place at the end, so adding a column
/// never depends on the setting being up to date.
pub fn column_order(data: &GridData) -> Vec<String> {
    let all: Vec<String> = crate::api::COLUMN_KEYS
        .iter()
        .map(|key| (*key).to_owned())
        .chain(data.fields.iter().map(|field| field.id.clone()))
        .collect();

    let mut ordered: Vec<String> = data
        .column_order
        .iter()
        .filter(|key| all.contains(key))
        .cloned()
        .collect();

    // A column the stored order says nothing about goes next to the one it was
    // declared after, rather than onto the end. An update that adds a built-in
    // column adds it for a reason — 遅延 belongs beside the task name — and the
    // end of the row is the one place it is no use. Projects that have never
    // been arranged are unaffected: their stored order is empty.
    for (index, key) in all.iter().enumerate() {
        if ordered.contains(key) {
            continue;
        }

        let after = all[..index]
            .iter()
            .rev()
            .find_map(|before| ordered.iter().position(|seen| seen == before));

        match after {
            Some(at) => ordered.insert(at + 1, key.clone()),
            // Declared before anything the project has an opinion about.
            None => ordered.insert(0, key.clone()),
        }
    }

    ordered
}

/// Column widths in pixels, stored as `key:px` pairs.
///
/// A width outside what a column can usefully be is dropped rather than
/// refused: the setting is cosmetic, and a bad one must not empty the table.
fn column_widths(stored: &HashMap<String, String>) -> HashMap<String, u32> {
    stored
        .get("column_widths")
        .map(|value| {
            value
                .split_whitespace()
                .filter_map(|pair| {
                    let (key, width) = pair.split_once(':')?;
                    let width: u32 = width.parse().ok()?;

                    (40..=600).contains(&width).then(|| (key.to_owned(), width))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Which days the day count leaves out.
///
/// The old single `workdays_only` switch stands in for the three calendar ones
/// when the individual keys have never been written: a project that ticked it
/// keeps counting the way it did.
fn counting(stored: &HashMap<String, String>) -> domain::Counting {
    let on = |key: &str| stored.get(key).is_some_and(|value| value == "1");
    let legacy = on("workdays_only");

    if stored.contains_key("counting") {
        domain::Counting {
            monday: on("skip_monday"),
            tuesday: on("skip_tuesday"),
            wednesday: on("skip_wednesday"),
            thursday: on("skip_thursday"),
            friday: on("skip_friday"),
            saturday: on("skip_saturday"),
            sunday: on("skip_sunday"),
            holidays: on("skip_holidays"),
            leave: on("skip_leave"),
        }
    } else if stored.contains_key("workdays_only") {
        // An older project that answered the single switch, either way. That
        // answer stands: raising the default must not quietly start skipping
        // days for somebody who said not to.
        domain::Counting {
            saturday: legacy,
            sunday: legacy,
            holidays: legacy,
            leave: true,
            ..domain::Counting::default()
        }
    } else {
        // Never asked. Weekends and holidays are days off.
        domain::Counting::default()
    }
}

/// Checks that a field belongs to the project, so one project cannot write
/// into another's master list by guessing an id.
pub async fn field_in_project(cx: &Cx, project_id: &str, field_id: &str) -> Result<()> {
    sqlx::query_as::<_, (String,)>(
        "SELECT id FROM project_fields WHERE id = ?1 AND project_id = ?2",
    )
    .bind(field_id)
    .bind(project_id)
    .fetch_optional(db::pool(cx))
    .await?
    .ok_or_not_found()?;

    Ok(())
}

/// The states this project uses, in the order they were defined.
///
/// A project that has never touched the list gets the built-in one rather than
/// an empty menu: the column has to mean something on day one.
pub async fn statuses(cx: &Cx, project_id: &str) -> Result<Vec<domain::Status>> {
    let rows = sqlx::query_as::<_, (String, String, Option<i64>)>(
        "SELECT name, color, percent FROM project_statuses
          WHERE project_id = ?1
          ORDER BY position, name",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    if rows.is_empty() {
        return Ok(domain::Status::defaults());
    }

    Ok(rows
        .into_iter()
        .map(|(name, color, percent)| domain::Status {
            name,
            color,
            percent,
        })
        .collect())
}

/// The statuses a new project starts from.
///
/// The installation's list if somebody has set one, and the shipped defaults
/// otherwise. Read once, at creation: see `0023_default_statuses.sql` for why
/// this is a copy rather than a subscription.
pub async fn default_statuses(cx: &Cx) -> Result<Vec<domain::Status>> {
    let rows = sqlx::query_as::<_, (String, String, Option<i64>)>(
        "SELECT name, color, percent FROM app_statuses ORDER BY position, name",
    )
    .fetch_all(db::pool(cx))
    .await?;

    if rows.is_empty() {
        return Ok(domain::Status::defaults());
    }

    Ok(rows
        .into_iter()
        .map(|(name, color, percent)| domain::Status {
            name,
            color,
            percent,
        })
        .collect())
}

/// Who a task can be assigned to.
///
/// The project's members by the name they chose, plus anyone already named on
/// a task — a plan that predates this list must not lose its assignments, and
/// people outside the tool still appear on plans.
pub async fn assignees(cx: &Cx, project_id: &str) -> Result<Vec<domain::Assignee>> {
    let hide = crate::open_access::hide_shared();
    let rows = sqlx::query_as::<_, (String, String, String)>(
        // Who is on this plan is a fact about the project; what colour they are
        // is a fact about the company. One person in two colours is unreadable
        // the moment you look at several projects at once.
        &format!(
            "SELECT names.name,
                COALESCE(assignees.color, '') AS color,
                COALESCE(assignees.background, '') AS background
           FROM (
             SELECT CASE WHEN users.display_name = '' THEN users.email ELSE users.display_name END
                    AS name
               FROM project_members
               JOIN users ON users.id = project_members.user_id
              WHERE project_members.project_id = ?1{hide}
             UNION
             SELECT TRIM(assignee) FROM tasks
              WHERE project_id = ?1 AND TRIM(assignee) <> ''
             UNION
             SELECT name FROM project_assignees WHERE project_id = ?1
           ) AS names
           LEFT JOIN assignees ON assignees.name = names.name
           LEFT JOIN project_assignee_order AS ordered
                  ON ordered.project_id = ?1 AND ordered.name = names.name
          -- The order the plan was given, then anyone it has not placed yet.
          ORDER BY ordered.position IS NULL, ordered.position, names.name"
        ),
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    Ok(rows
        .into_iter()
        .map(|(name, color, background)| domain::Assignee {
            name,
            color,
            background,
        })
        .collect())
}

/// Leave by assignee, oldest first.
///
/// A person is away, not a project, so there is one table for the installation.
/// What comes back is the part of it belonging to people named on this plan:
/// drawing another department's week helps nobody.
pub async fn leaves(cx: &Cx, project_id: &str) -> Result<Vec<domain::Leave>> {
    let hide = crate::open_access::hide_shared();
    let rows = sqlx::query_as::<_, (String, String, String, String, String, String)>(&format!(
        "SELECT id, assignee, start_date, end_date, note, kind
           FROM leaves
          WHERE assignee IN (
             SELECT CASE WHEN users.display_name = '' THEN users.email ELSE users.display_name END
               FROM project_members
               JOIN users ON users.id = project_members.user_id
              WHERE project_members.project_id = ?1{hide}
             UNION
             SELECT TRIM(assignee) FROM tasks
              WHERE project_id = ?1 AND TRIM(assignee) <> ''
             UNION
             SELECT name FROM project_assignees WHERE project_id = ?1
          )
          ORDER BY start_date, assignee"
    ))
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    Ok(rows
        .into_iter()
        .map(|(id, assignee, start, end, note, kind)| domain::Leave {
            id,
            assignee,
            start,
            end,
            note,
            kind,
        })
        .collect())
}

/// The project's settings as a map.
pub async fn settings(cx: &Cx, project_id: &str) -> Result<HashMap<String, String>> {
    let rows = sqlx::query_as::<_, (String, String)>(
        "SELECT key, value FROM project_settings WHERE project_id = ?1",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    Ok(rows.into_iter().collect())
}

/// Stores one setting, or removes it when `value` is empty.
pub async fn set_setting(cx: &Cx, project_id: &str, key: &str, value: &str) -> Result<()> {
    if value.is_empty() {
        sqlx::query("DELETE FROM project_settings WHERE project_id = ?1 AND key = ?2")
            .bind(project_id)
            .bind(key)
            .execute(db::pool(cx))
            .await?;

        return Ok(());
    }

    sqlx::query(
        "INSERT INTO project_settings (project_id, key, value) VALUES (?1, ?2, ?3)
         ON CONFLICT (project_id, key) DO UPDATE SET value = excluded.value",
    )
    .bind(project_id)
    .bind(key)
    .bind(value)
    .execute(db::pool(cx))
    .await?;

    Ok(())
}

/// The project's own columns, in order, with their master lists.
pub async fn fields(cx: &Cx, project_id: &str) -> Result<Vec<domain::Field>> {
    let rows = sqlx::query_as::<_, (String, String, String)>(
        "SELECT id, label, kind FROM project_fields WHERE project_id = ?1 ORDER BY sort_key",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    let options = sqlx::query_as::<_, (String, String, String, String)>(
        "SELECT project_field_options.field_id, project_field_options.value,
                project_field_options.color, project_field_options.background
           FROM project_field_options
           JOIN project_fields ON project_fields.id = project_field_options.field_id
          WHERE project_fields.project_id = ?1
          ORDER BY project_field_options.sort_key",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    // Which fields have anything written in them. Changing a field's kind is
    // safe while it is empty and a way to lose meaning once it is not.
    let used: std::collections::HashSet<String> = sqlx::query_as::<_, (String,)>(
        "SELECT DISTINCT task_field_values.field_id
           FROM task_field_values
           JOIN project_fields ON project_fields.id = task_field_values.field_id
          WHERE project_fields.project_id = ?1 AND TRIM(task_field_values.value) <> ''",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?
    .into_iter()
    .map(|(id,)| id)
    .collect();

    let mut by_field: HashMap<String, Vec<domain::Option_>> = HashMap::new();
    for (field_id, value, color, background) in options {
        by_field.entry(field_id).or_default().push(domain::Option_ {
            value,
            color,
            background,
        });
    }

    Ok(rows
        .into_iter()
        .map(|(id, label, kind)| domain::Field {
            options: by_field.remove(&id).unwrap_or_default(),
            in_use: used.contains(&id),
            id,
            label,
            kind,
        })
        .collect())
}

/// Every custom value in the project, grouped by task.
pub async fn field_values(
    cx: &Cx,
    project_id: &str,
) -> Result<HashMap<String, HashMap<String, String>>> {
    let rows = sqlx::query_as::<_, (String, String, String)>(
        "SELECT task_field_values.task_id, task_field_values.field_id, task_field_values.value
           FROM task_field_values
           JOIN tasks ON tasks.id = task_field_values.task_id
          WHERE tasks.project_id = ?1",
    )
    .bind(project_id)
    .fetch_all(db::pool(cx))
    .await?;

    let mut values: HashMap<String, HashMap<String, String>> = HashMap::new();
    for (task_id, field_id, value) in rows {
        values.entry(task_id).or_default().insert(field_id, value);
    }

    Ok(values)
}

/// One custom value, or an empty string where there is none.
pub async fn field_value(cx: &Cx, task_id: &str, field_id: &str) -> String {
    sqlx::query_as::<_, (String,)>(
        "SELECT value FROM task_field_values WHERE task_id = ?1 AND field_id = ?2",
    )
    .bind(task_id)
    .bind(field_id)
    .fetch_optional(db::pool(cx))
    .await
    .ok()
    .flatten()
    .map(|(value,)| value)
    .unwrap_or_default()
}

/// Stores one custom value, removing the row when the value is cleared.
pub async fn set_field_value(
    cx: &Cx,
    project_id: &str,
    task_id: &str,
    field_id: &str,
    value: &str,
) -> Result<()> {
    // Scoped to the project so a field id from elsewhere cannot be written.
    let (belongs,) = sqlx::query_as::<_, (bool,)>(
        "SELECT EXISTS(SELECT 1 FROM project_fields WHERE id = ?1 AND project_id = ?2)",
    )
    .bind(field_id)
    .bind(project_id)
    .fetch_one(db::pool(cx))
    .await?;

    if !belongs {
        return Err(topcoat::router::error::not_found().into());
    }

    if value.is_empty() {
        sqlx::query("DELETE FROM task_field_values WHERE task_id = ?1 AND field_id = ?2")
            .bind(task_id)
            .bind(field_id)
            .execute(db::pool(cx))
            .await?;

        return Ok(());
    }

    sqlx::query(
        "INSERT INTO task_field_values (task_id, field_id, value) VALUES (?1, ?2, ?3)
         ON CONFLICT (task_id, field_id) DO UPDATE SET value = excluded.value",
    )
    .bind(task_id)
    .bind(field_id)
    .bind(value)
    .execute(db::pool(cx))
    .await?;

    Ok(())
}

/// The order key that appends a column, or an option, to the end of its list.
pub async fn next_key(cx: &Cx, sql: &str, scope: &str) -> Result<String> {
    let last = sqlx::query_as::<_, (String,)>(sql)
        .bind(scope)
        .fetch_optional(db::pool(cx))
        .await?;

    Ok(crate::sortkey::between(
        last.as_ref().map(|(key,)| key.as_str()),
        None,
    ))
}

#[cfg(test)]
mod tests {
    use super::{column_order, decode, slugify};
    use crate::domain::GridData;

    /// A column an old setting never heard of goes where it was declared, not
    /// onto the end. 遅延 was added second, beside the task name, and the end of
    /// the row is the one place a column about lateness is no use.
    #[test]
    fn a_new_column_lands_next_to_the_one_it_follows() {
        let mut data = GridData::empty("p", 0);
        // An order stored before 遅延 and 予定進捗 existed.
        data.column_order = ["name", "assignee", "status", "start", "end", "note"]
            .iter()
            .map(|key| (*key).to_owned())
            .collect();

        let order = column_order(&data);
        let at = |key: &str| order.iter().position(|seen| seen == key).unwrap();

        assert_eq!(at("late"), at("name") + 1, "{order:?}");
        assert!(at("targets") > at("days"), "{order:?}");
        assert!(at("targets") < at("actual_start"), "{order:?}");
        // What the project did arrange stays arranged.
        assert!(at("assignee") < at("status") && at("status") < at("start"));
    }

    /// A project that never arranged anything gets the declared order whole.
    #[test]
    fn an_untouched_project_takes_the_order_as_declared() {
        let order = column_order(&GridData::empty("p", 0));

        assert_eq!(order.first().map(String::as_str), Some("name"));
        assert_eq!(order.get(1).map(String::as_str), Some("late"));
        assert_eq!(order.last().map(String::as_str), Some("note"));
    }

    #[test]
    fn spaces_become_separators() {
        assert_eq!(slugify("Release Plan 2026"), "release-plan-2026");
        assert_eq!(slugify("  余白  だらけ  "), "余白-だらけ");
    }

    /// Japanese stays: the address bar shows it decoded, and a readable link is
    /// the whole point.
    #[test]
    fn japanese_survives() {
        assert_eq!(slugify("リリース計画"), "リリース計画");
        assert_eq!(slugify("2026年度 上期"), "2026年度-上期");
    }

    /// Anything that means something to a URL is taken out rather than escaped.
    #[test]
    fn url_punctuation_is_dropped() {
        assert_eq!(slugify("a/b?c#d"), "a-b-c-d");
        assert_eq!(slugify("【重要】設計・実装"), "重要-設計-実装");
    }

    #[test]
    fn separators_never_double_up_or_dangle() {
        assert_eq!(slugify("a   ///   b"), "a-b");
        assert_eq!(slugify("--- 端 ---"), "端");
    }

    #[test]
    fn a_name_with_nothing_usable_slugs_to_nothing() {
        assert_eq!(slugify("///"), "");
        assert_eq!(slugify("   "), "");
    }

    /// The round trip that matters: a name becomes an id, a browser encodes it
    /// into the address, and the drawer has to find the project again.
    #[test]
    fn an_encoded_address_reads_back_as_the_id() {
        assert_eq!(decode("%E3%83%AA%E3%83%AA%E3%83%BC%E3%82%B9"), "リリース");
        assert_eq!(decode("test-project"), "test-project");
        assert_eq!(
            decode("2026%E5%B9%B4%E5%BA%A6-%E4%B8%8A%E6%9C%9F"),
            "2026年度-上期"
        );
    }

    /// Half-written escapes belong to no project, and answering with a panic
    /// would make a stray address a way to take the app down.
    #[test]
    fn a_broken_escape_is_left_alone() {
        assert_eq!(decode("%"), "%");
        assert_eq!(decode("%zz"), "%zz");
        assert_eq!(decode("%E3%"), "%E3%");
    }
}
