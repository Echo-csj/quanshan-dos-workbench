/* ============================================
   teachers.js — 教师管理
   花名册展示（岗位英文编码 / 工龄动态 / 证书 chips）
   + 部门分栏（教学部 / 教研部，各自独立统计与表格）
   + Excel 上传批量更新（字段映射容错 → 预览差异 → 确认 upsert）
   + 标准模板下载（含岗位编码对照表）
   主键 = name + subjectGroup（无工号）
   ============================================ */

(function() {

  // ---------- 岗位编码对照表（code → 中文全称）----------
  var POSITION_CODEBOOK = {
    DOST: '教学校长实习生',
    TRM:  '学科组长',
    TRMT: '学科组长实习生',
    TRS:  '学科带头人',
    TR:   '教师',
    GPS2: '管培生',
    JIR:  '初级教研员',
    IIR:  '中级教研员',
    AIR:  '高级教研员'
  };
  // 反向：中文全称 → code（上传时把中文岗位归一为编码）
  var POSITION_NAME_TO_CODE = {};
  Object.keys(POSITION_CODEBOOK).forEach(function(k) { POSITION_NAME_TO_CODE[POSITION_CODEBOOK[k]] = k; });

  var SUBJECT_GROUPS = ['数学', '英语', '文综', '理综'];

  // ---------- 部门（人事归属）：教学部 / 教研部 ----------
  // 组织真相（用户确认）：
  //   · 本工作台是「泉山校区」的工作台 → 教学部 = 泉山校区教学部；
  //   · 集团/总部岗位不归属任何校区，总部教师统一用「哲师校区」（综合校区）那套系统排课；
  //   · 教研部 = 集团教研部（总部教师），其中有人会到泉山校区「协校代课」。
  // 因此 **部门（人事归属）≠ 校区（排课体系）**：
  //   出现在哲师校区课表 → 可推断为总部/教研部教师；
  //   出现在泉山校区课表 → **不能**反推教学部（教研部教师也会在泉山代课）。
  var DEPTS = ['教学部', '教研部'];
  var DEFAULT_DEPT = '教学部';
  var DEPT_DESC = { '教学部': '泉山校区教学部', '教研部': '集团教研部 · 哲师校区排课' };
  var DEPT_LABEL = { '教学部': '教学部（泉山）', '教研部': '教研部（集团）' };
  var ZHESHI_DEPT = '教研部';
  // 两套排课体系的课程表存储键（见 js/views/schedule.js 的 App.campus.scheduleKey/schedulesKey）
  var ZHESHI_SCHED_KEY = 'schedule_zheshi';
  var ZHESHI_SCHEDS_KEY = 'schedules_zheshi';
  var QUANSHAN_SCHED_KEY = 'schedule';
  var QUANSHAN_SCHEDS_KEY = 'schedules';

  // ---------- 标签体系（可点击编辑；支持自定义）----------
  // 注：离职 / 待离职 不再作为自由标签，改由结构化 status 字段统一管理（见 statusOf）
  var TAG_PALETTE = ['跨学科'];
  var TAG_COLORS = {
    '跨学科': '#0EA5E9',
    '离职':   '#9CA3AF',
    '待离职': '#F59E0B'
  };
  // 表头别名（容错映射）
  var HEADER_MAP = {
    name:        ['姓名', '教师', '老师', '名称'],
    subjectGroup:['学科组', '科组'],
    dept:        ['部门', '所属部门', '事业部'],
    positionCode:['岗位', '职位', '职务'],
    entryDate:   ['入职日期', '入职', '入职时间', '入职年月'],
    school:      ['毕业院校', '院校', '学校'],
    degree:      ['学历'],
    major:       ['专业'],
    certificates:['证书', '资格证书', '资格']
  };

  // 学历可选项（行内下拉编辑仅此两项，不允许手动输入）
  var DEGREE_OPTIONS = ['本科', '硕士'];

  var SUBJECT_COLORS = {
    '数学': '#4F46E5', '英语': '#0EA5E9', '文综': '#F59E0B', '理综': '#10B981'
  };

  // 视图筛选状态
  var filterDept = DEFAULT_DEPT;  // 当前部门栏：教学部（默认）/ 教研部
  var filterSubject = '';
  var filterPos = '';
  var search = '';
  // 状态档位：'onboard'（在职中，默认隐藏离职）/ 'left'（仅离职教师）/ 'all'（全部）
  var filterStatus = 'onboard';

  // 编辑弹窗状态
  var edId = null;
  var edTags = [];

  // 学历行内编辑状态（当前正在编辑的教师 id；null=非编辑态）
  var degEditId = null;

  function pad2(n) { n = String(n); return n.length < 2 ? '0' + n : n; }

  // 学科组归一：去除「科组/组/教研组/备课组/学科」等后缀并关键词归一，
  // 使「数学」「数学组」「数学科组」「数学教研组」与「数学」视为同一组
  function canonSubject(s) {
    s = String(s || '').trim();
    if (!s)  return '';
    s = s.replace(/科组$|教研组$|备课组$|学科组$|组$|学科$/, '');
    if (s.indexOf('数学') >= 0) return '数学';
    if (s.indexOf('英语') >= 0) return '英语';
    if (s.indexOf('文综') >= 0) return '文综';
    if (s.indexOf('理综') >= 0) return '理综';
    return s;
  }

  // 部门归一：任何写法（教研部 / 教研 / 教学部 / 教学）归到两个标准值；
  // 空值返回 ''（由 deptOf 兜底为教学部）；无法识别的原值保留，UI 以「原值」兜底展示
  function normDept(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return '';
    if (s.indexOf('教研') >= 0) return '教研部';
    if (s.indexOf('教学') >= 0) return '教学部';
    return s;
  }
  // 教师的部门归属（缺省 = 教学部，兼容部门字段上线前的存量数据）
  function deptOf(t) { return normDept(t && t.dept) || DEFAULT_DEPT; }

  // 渲染读取：子台视角读总台教师数据（全量只读，暂不分片）
  function getTeachers() { return (App.viewData().teachers) || []; }
  // 写入用：总是本地 store（总台编辑教师；子台视角下编辑入口已隐藏）
  function localTeachers() { return App.store.get('teachers') || []; }

  function hasTag(t, tag) { return Array.isArray(t.tags) && t.tags.indexOf(tag) >= 0; }

  function posName(code) { return POSITION_CODEBOOK[code] || code || ''; }

  // 状态 = 结构化 status 字段（单一事实来源）；缺省时回退到旧 tag 派生，保证旧数据不崩
  function statusOf(t) {
    if (t && t.status === 'left') return 'left';
    if (t && t.status === 'pending') return 'pending';
    if (t && t.status === 'active') return 'active';
    if (hasTag(t, '离职')) return 'left';      // 旧数据回退
    if (hasTag(t, '待离职')) return 'pending'; // 旧数据回退
    return 'active';
  }
  // 颜色 + 图标 + 文字三重编码（色觉障碍友好），标注于姓名栏
  var STATUS_META = {
    active:  { label: '在职',   glyph: '●', cls: 'status-active' },
    pending: { label: '待离职', glyph: '▲', cls: 'status-pending' },
    left:    { label: '离职',   glyph: '■', cls: 'status-left' }
  };

  // 把任意岗位值归一为英文编码
  function normPos(val) {
    if (val == null) return '';
    var s = String(val).trim();
    if (!s) return '';
    if (POSITION_CODEBOOK[s]) return s;                  // 已是编码
    if (POSITION_NAME_TO_CODE[s]) return POSITION_NAME_TO_CODE[s]; // 中文全称 → 编码
    for (var k in POSITION_NAME_TO_CODE) { if (s.indexOf(k) >= 0) return POSITION_NAME_TO_CODE[k]; }
    return s; // 未知 → 原样返回（预览会标黄）
  }

  // 学历归一：空→''；本科/硕士原样；其他值原样保留（显示可见，编辑下拉中作为原值兜底项）
  function normDegree(val) {
    if (val == null) return '';
    var s = String(val).trim();
    return s;
  }

  function splitCerts(val) {
    if (val == null) return [];
    var s = String(val).trim();
    if (!s || s === '无' || s === '无证书' || s === '-' || s === '—') return [];
    return s.split(/[,，、|\/]/).map(function(x) { return x.trim(); }).filter(Boolean);
  }

  function parseEntryDate(val) {
    if (val == null || val === '') return '';
    if (val instanceof Date) return val.getFullYear() + '-' + pad2(val.getMonth() + 1) + '-' + pad2(val.getDate());
    var s = String(val).trim();
    var m = s.match(/(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
    if (m) return m[1] + '-' + pad2(+m[2]) + '-' + pad2(+m[3]);
    return s;
  }

  function esc(s) { return App.util.escapeHtml(s == null ? '' : s); }

  // ---------- 学历单元格（非编辑态=纯文本；编辑态=下拉，仅本科/硕士）----------
  function degreeCellHtml(t) {
    if (degEditId === t.id) {
      // 编辑态：下拉选择，选中即保存；blur / Esc 取消（数据不动）
      var cur = t.degree || '';
      var h = '<select id="deg-select" class="form-input form-input-sm degree-select" '
        + 'onchange="App.views.teachers.commitDegreeEdit(\'' + App.util.escapeAttr(t.id) + '\', this.value)" '
        + 'onblur="App.views.teachers.cancelDegreeEdit()" '
        + 'onkeydown="App.views.teachers.degreeKeydown(event)">';
      if (!cur) {
        h += '<option value="" disabled selected>选择学历…</option>';
      } else if (DEGREE_OPTIONS.indexOf(cur) < 0) {
        // Excel 导入的非标准原值：保留展示，仍只能选本科/硕士替换
        h += '<option value="' + esc(cur) + '" selected>' + esc(cur) + '（原值）</option>';
      }
      DEGREE_OPTIONS.forEach(function(d) {
        h += '<option value="' + d + '"' + (cur === d ? ' selected' : '') + '>' + d + '</option>';
      });
      h += '</select>';
      return h;
    }
    // 非编辑态：普通文本（与现有列样式一致）
    return '<span class="degree-text" onclick="App.views.teachers.startDegreeEdit(\'' + App.util.escapeAttr(t.id) + '\', event)" title="点击选择学历">' + esc(t.degree || '—') + '</span>';
  }

  // ---------- 姓名栏：颜色 + 图标 + 文字 状态标识（色弱友好）----------
  function nameCellHtml(t, sm) {
    var left = sm.cls === 'status-left';
    var h = '<span class="name-status ' + sm.cls + '" title="' + esc(sm.label) + '">';
    h += '<span class="ns-glyph">' + sm.glyph + '</span>';
    h += '<strong class="ns-name"' + (left ? ' style="text-decoration:line-through"' : '') + '>' + esc(t.name) + '</strong>';
    h += '</span>';
    return h;
  }

  // ---------- 渲染 ----------
  function render() {
    var container = document.getElementById('view-container');
    if (!container) return;
    var isSub = !!App.isSub();
    var subName = isSub && App.subContext ? App.subContext.myName() : null;
    var allTeachers = getTeachers();

    // 权限规则：所有子工作台均可查看全部教师（不再按本科组过滤），
    // 仅隐藏「毕业院校 / 学历 / 专业」三字段（见下方表头与行渲染的 isSub 分支）。

    // 部门分栏：整页统计与表格只看当前部门；部门人数角标（含在职/待离职，不含离职）
    var deptCount = { '教学部': 0, '教研部': 0 };
    allTeachers.forEach(function(t) {
      var d = deptOf(t);
      if (statusOf(t) === 'left') return;
      if (deptCount[d] == null) deptCount[d] = 0;
      deptCount[d]++;
    });
    // 防御：若存量数据出现第三种部门值，且当前选中的是它，则回落到教学部
    if (filterDept !== '教学部' && filterDept !== '教研部' && !deptCount[filterDept]) filterDept = DEFAULT_DEPT;
    var teachers = allTeachers.filter(function(t) { return deptOf(t) === filterDept; });
    // 教研部板块：泉山课表名单仅用于标注「泉山代课」（不参与部门判定）
    var qsNames = (filterDept === ZHESHI_DEPT) ? quanshanNames() : null;

    // 统计：教师总数与学科组/岗位分布均【不含离职教师】。
    // 离职教师单独以「离职 X」呈现（见下方 stat-left），并在「离职教师」档位查看完整留存信息与历史待办；
    // 这样“共 N 人”与各学科组/岗位分布自洽（学科组人数之和 = 总数），且反映当前在岗名册。
    var statusCount = { active: 0, pending: 0, left: 0 };
    var stats = { total: 0, bySubject: {}, byPos: {} };
    teachers.forEach(function(t) {
      var st = statusOf(t);
      statusCount[st]++;
      if (st === 'left') return; // 离职不计入名册统计（总数 / 学科组 / 岗位）
      stats.bySubject[canonSubject(t.subjectGroup)] = (stats.bySubject[canonSubject(t.subjectGroup)] || 0) + 1;
      stats.byPos[t.positionCode] = (stats.byPos[t.positionCode] || 0) + 1;
      stats.total++;
    });

    var html = '';
    html += '<div class="page-head"><h1 class="page-title">教师管理</h1>';
    html += '<p class="page-sub">花名册 · 部门分栏（教学部＝泉山 / 教研部＝集团）· 岗位英文编码 · 工龄动态计算 · 支持 Excel 批量更新</p></div>';

    // 部门板块切换（两个板块共用一份花名册，按「部门」字段归集）
    html += '<div class="tch-dept-boards">';
    DEPTS.forEach(function(d) {
      var n = deptCount[d] || 0;
      var on = (filterDept === d);
      html += '<button class="tch-dept' + (on ? ' active' : '') + '" onclick="App.views.teachers.setDept(\'' + d + '\')">';
      html += '<span class="tdb-row"><span class="tdb-name">' + d + '</span><span class="tdb-num">' + n + '</span></span>';
      html += '<span class="tdb-sub">' + (DEPT_DESC[d] || '') + '</span>';
      html += '</button>';
    });
    html += '</div>';

    // 工具栏
    html += '<div class="teacher-toolbar">';
    html += '<div class="teacher-filters">';
    html += '<select class="form-input form-input-sm" id="tch-filter-subject" onchange="App.views.teachers.onFilterChange()">';
    html += '<option value="">全部学科组</option>';
    SUBJECT_GROUPS.forEach(function(sg) {
      html += '<option value="' + sg + '"' + (filterSubject === sg ? ' selected' : '') + '>' + sg + ' (' + (stats.bySubject[sg] || 0) + ')</option>';
    });
    html += '</select>';
    html += '<select class="form-input form-input-sm" id="tch-filter-pos" onchange="App.views.teachers.onFilterChange()">';
    html += '<option value="">全部岗位</option>';
    Object.keys(POSITION_CODEBOOK).forEach(function(code) {
      html += '<option value="' + code + '"' + (filterPos === code ? ' selected' : '') + '>' + code + ' · ' + POSITION_CODEBOOK[code] + ' (' + (stats.byPos[code] || 0) + ')</option>';
    });
    html += '</select>';
    html += '<input type="text" class="form-input form-input-sm" id="tch-search" placeholder="' + (isSub ? '搜索姓名/证书/状态…' : '搜索姓名/院校/专业/证书/状态…') + '" value="' + esc(search) + '" oninput="App.views.teachers.onSearchChange(this.value)">';
    html += '</div>';
    html += '<div class="teacher-actions">';
    if (!App.isSub()) {
      html += '<button class="btn btn-primary btn-sm" onclick="App.views.teachers.addTeacher()">' + App.util.svgIcon('plus', 15) + ' 新建教师</button>';
      html += '<button class="btn btn-secondary btn-sm" onclick="App.views.teachers.downloadTemplate()">' + App.util.svgIcon('download', 15) + ' 下载模板</button>';
      html += '<button class="btn btn-primary btn-sm" onclick="document.getElementById(\'tch-file-input\').click()">' + App.util.svgIcon('upload', 15) + ' 上传 Excel 更新</button>';
      html += '<input type="file" id="tch-file-input" accept=".xlsx,.xls" style="display:none" onchange="App.views.teachers.handleFile(this)">';
    } else {
      html += '<span class="muted" style="font-size:12px">教师数据来自总工作台 · 只读</span>';
    }
    html += '</div>';
    html += '</div>';

    // 状态档位切换（在职中默认隐藏离职教师）
    html += '<div class="tch-status-tabs">';
    [['onboard', '在职中'], ['left', '离职教师'], ['all', '全部']].forEach(function(tb) {
      html += '<button class="tch-tab' + (filterStatus === tb[0] ? ' active' : '') + '" onclick="App.views.teachers.setStatusTab(\'' + tb[0] + '\')">' + tb[1] + '</button>';
    });
    html += '</div>';
    html += '<p class="tch-status-hint muted">离职教师默认隐藏于「在职中」；切到「离职教师」可查看留存信息与历史待办。当前档位共 <b>' + (filterStatus === 'left' ? statusCount.left : (filterStatus === 'all' ? teachers.length : (teachers.length - statusCount.left))) + '</b> 人。</p>';

    // 教研部板块：哲师校区人员匹配提示（哲师校区 = 教研部，便于核对两处名单）
    if (filterDept === ZHESHI_DEPT) html += zheshiBarHtml(allTeachers, isSub, qsNames);

    // 统计条
    html += '<div class="teacher-stats">';
    html += '<span class="stat-pill">本部门共 <b>' + stats.total + '</b> 人</span>';
    SUBJECT_GROUPS.forEach(function(sg) {
      var c = SUBJECT_COLORS[sg] || '#888';
      var mine = isSub && subName && canonSubject(subName) === sg;
      html += '<span class="stat-pill"><span class="dot" style="background:' + c + '"></span>' + sg + ' ' + (stats.bySubject[sg] || 0) + (mine ? ' · 我的科组' : '') + '</span>';
    });
    html += '<span class="stat-pill stat-active"><span class="dot" style="background:#16A34A"></span>在职 ' + statusCount.active + '</span>';
    html += '<span class="stat-pill stat-pending"><span class="dot" style="background:#F97316"></span>待离职 ' + statusCount.pending + '</span>';
    html += '<span class="stat-pill stat-left"><span class="dot" style="background:#94A3B8"></span>离职 ' + statusCount.left + '</span>';
    var msPending = (App.views.teacherMilestones && App.views.teacherMilestones.pendingCount) ? App.views.teacherMilestones.pendingCount() : 0;
    if (msPending > 0) html += '<span class="stat-pill stat-ms"><span class="dot" style="background:#4F46E5"></span>发展提醒 ' + msPending + '</span>';
    html += '</div>';

    // 表格
    var list = teachers.filter(function(t) {
      // 状态档位过滤（在职中隐藏离职；离职教师档仅显示离职）
      var st0 = statusOf(t);
      if (filterStatus === 'onboard' && st0 === 'left') return false;
      if (filterStatus === 'left' && st0 !== 'left') return false;
      if (filterSubject && canonSubject(t.subjectGroup) !== filterSubject) return false;
      if (filterPos && t.positionCode !== filterPos) return false;
      if (search) {
        var q = search.toLowerCase();
        var sm = STATUS_META[statusOf(t)];
        var hay = [t.name, t.subjectGroup, sm.label, (t.certificates || []).join(' '), (t.tags || []).join(' '), posName(t.positionCode)];
        if (!isSub) hay.push(t.school, t.major, t.degree);
        hay = hay.join(' ').toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
    // 按入职日期升序（老→新）
    list.sort(function(a, b) { return (a.entryDate || '').localeCompare(b.entryDate || ''); });

    if (teachers.length === 0) {
      // 本部门无人：给出归属引导（否则切过去一片空白，不知道数据去哪了）
      html += deptEmptyHtml(allTeachers, isSub);
    } else if (filterStatus === 'left') {
      html += renderLeaveTable(list, isSub);
    } else {
      html += '<div class="card table-card">';
      html += '<table class="teacher-table">';
      html += '<thead><tr>';
      html += '<th style="width:40px">#</th>';
      html += '<th style="width:84px">姓名</th>';
      html += '<th style="width:76px">学科组</th>';
      html += '<th style="width:60px">岗位</th>';
      html += '<th style="width:92px">入职日期</th>';
      html += '<th style="width:80px">工龄</th>';
      if (!isSub) {
        html += '<th style="width:132px">毕业院校</th>';
        html += '<th style="width:72px">学历</th>';
        html += '<th>专业</th>';
      }
      html += '<th style="width:180px">证书</th>';
      html += '</tr></thead><tbody>';
      if (list.length === 0) {
        html += '<tr><td colspan="' + (isSub ? 7 : 10) + '" class="empty-row">无匹配教师</td></tr>';
      } else {
        list.forEach(function(t, i) {
          var sc = SUBJECT_COLORS[canonSubject(t.subjectGroup)] || '#888';
          var st = statusOf(t);
          var sm = STATUS_META[st];
          var certs = (t.certificates || []).map(function(c) {
            return '<span class="cert-chip">' + esc(c) + '</span>';
          }).join('');
          var certHtml = certs ? '<span class="certs">' + certs + '</span>' : '<span class="muted">—</span>';
          var posBadge = '<span class="pos-badge" title="' + esc(posName(t.positionCode)) + '">' + esc(t.positionCode || '—') + '</span>';
          var rowCls = st === 'left' ? ' class="row-leave"' : (st === 'pending' ? ' class="row-pending"' : ' class="row-active"');
          var rowClick = App.isSub() ? '' : ' style="cursor:pointer" onclick="App.views.teachers.openEdit(\'' + App.util.escapeAttr(t.id) + '\')" title="点击编辑"';
          html += '<tr' + rowCls + rowClick + '>';
          html += '<td class="mono muted">' + (i + 1) + '</td>';
          html += '<td class="name-cell">' + nameCellHtml(t, sm) + '</td>';
          html += '<td><span class="dot" style="background:' + sc + ';margin-right:4px"></span>' + esc(t.subjectGroup) + '</td>';
          html += '<td>' + posBadge + '</td>';
          html += '<td class="mono">' + esc(t.entryDate || '—') + '</td>';
          html += '<td class="mono">' + App.util.workAge(t.entryDate) + '</td>';
          if (!isSub) {
            html += '<td class="school-cell">' + esc(t.school || '—') + '</td>';
            html += '<td class="degree-cell">' + degreeCellHtml(t) + '</td>';
            html += '<td class="major-cell">' + esc(t.major || '—') + '</td>';
          }
          html += '<td class="cert-cell">' + certHtml + '</td>';
          html += '</tr>';
        });
      }
      html += '</tbody></table>';
      html += '</div>';
    }

    // 教师职业发展关键节点提醒面板
    if (App.views.teacherMilestones && App.views.teacherMilestones.panelHtml) {
      html += App.views.teacherMilestones.panelHtml();
    }

    // 说明
    html += '<div class="teacher-help">';
    html += '<p><b>岗位编码对照</b>：';
    Object.keys(POSITION_CODEBOOK).forEach(function(code) {
      html += '<span class="codebook-item"><b>' + code + '</b> ' + POSITION_CODEBOOK[code] + '</span>';
    });
    html += '</p>';
    html += '<p class="muted">💡 <b>部门分栏</b>：顶部「教学部 / 教研部」是两个板块，共用同一份花名册，按每位教师的<b>部门</b>字段归集（未标注的老数据计入教学部）。部门是<b>人事归属</b>：教学部＝泉山校区教学部，教研部＝集团教研部（总部教师）；「学科组」是另一维度（数学/英语/文综/理综）。<b>校区是排课体系</b>：集团岗位不归属任何校区，总部教师统一在<b>哲师校区</b>那套系统排课，其中有人还会到泉山<b>协校代课</b>——所以「出现在泉山课表」不能用来判断谁属于教学部。教研部板块顶部会显示哲师校区课表（总部教师）与花名册的匹配账（已归入/待归入/课表有而花名册无/其中在泉山代课几人），点一次即可批量归入。切换板块时学科组/岗位筛选会自动重置。教师<b>状态标注在姓名栏</b>：在职（绿 ●）/ 待离职（橙 ▲）/ 离职（灰 ■，姓名划线），颜色 + 图标 + 文字三重标识，色觉障碍也可辨识；顶部统计条直接显示三类人数分布；点击任意教师行可<b>编辑资料</b>（部门、学科组、岗位、学历、入职日期、证书、标签），并可删除；点击「学历」单元格可直接行内下拉选择（仅 本科 / 硕士，Esc 或点其他处取消）；标签支持「跨学科 / 离职 / 待离职」及自定义；上传 Excel 按「姓名 + 学科组」识别——已存在则更新、不存在则新增（已有标签不受影响，Excel 无学历列时不改动已有学历，无部门列时不改动已有部门）；岗位列填中文全称（如"中级教研员"）或编码（如 IIR）均可，自动归一为编码；工龄不入库，按入职日期实时计算。</p>';
    html += '</div>';

    container.innerHTML = html;
  }

  // ---------- 筛选 ----------
  function onFilterChange() {
    filterSubject = (document.getElementById('tch-filter-subject') || {}).value || '';
    filterPos = (document.getElementById('tch-filter-pos') || {}).value || '';
    render();
  }
  function onSearchChange(v) {
    search = v || '';
    // 防抖
    if (window.__tchSearchTimer) clearTimeout(window.__tchSearchTimer);
    window.__tchSearchTimer = setTimeout(render, 200);
  }

  // 状态档位切换
  function setStatusTab(k) { filterStatus = k; render(); }

  // 部门板块切换（切栏目时重置学科组/岗位筛选，避免“切过去被旧筛选挡成空白”的假象）
  function setDept(d) {
    if (!d || d === filterDept) return;
    filterDept = d;
    filterSubject = '';
    filterPos = '';
    render();
  }

  // ---------- 两套排课体系的人员名单 ----------
  // 课程表键不在子台镜像白名单里（MIRROR_KEYS），子台需直接取总台数据
  function readSchedKey(key) {
    var md = (App.subContext && App.subContext.getMasterData) ? App.subContext.getMasterData() : null;
    if (md && md[key] !== undefined) return md[key];
    return App.store.get(key);
  }

  // 某套课表里出现过的教师姓名集合：当前周 + 所有已抓取周（跨周去重）
  function namesInSchedule(schedKey, schedsKey) {
    var out = {};
    var cur = readSchedKey(schedKey);
    var map = readSchedKey(schedsKey) || {};
    var weeks = [cur];
    Object.keys(map).forEach(function(k) { weeks.push(map[k]); });
    weeks.forEach(function(w) {
      if (!w || !w.teachers || !w.teachers.length) return;
      w.teachers.forEach(function(t) {
        var n = (t && t.name) ? String(t.name).trim() : '';
        if (n) out[n] = 1;
      });
    });
    return out;
  }

  // 哲师校区（综合校区 / 总部教师排课）名单 → 用于归入教研部
  function zheshiNames() { return namesInSchedule(ZHESHI_SCHED_KEY, ZHESHI_SCHEDS_KEY); }
  // 泉山校区课表名单 → **仅用于标注「泉山代课」**，不参与部门判定（教研部教师也会在泉山代课）
  function quanshanNames() { return namesInSchedule(QUANSHAN_SCHED_KEY, QUANSHAN_SCHEDS_KEY); }

  // 哲师校区人员 × 花名册 的匹配账：已归入 / 待归入 / 课表里有但花名册找不到
  function zheshiMatch(allTeachers) {
    var zs = Object.keys(zheshiNames());
    var byName = {};
    (allTeachers || []).forEach(function(t) { byName[String(t.name || '').trim()] = t; });
    var res = { total: zs.length, inDept: 0, pending: [], missing: [] };
    zs.forEach(function(n) {
      var t = byName[n];
      if (!t) { res.missing.push(n); return; }
      if (deptOf(t) === ZHESHI_DEPT) res.inDept++;
      else res.pending.push(t);
    });
    return res;
  }

  // 教研部板块的人员匹配提示条（常驻显示，便于核对两处名单是否一致）
  function zheshiBarHtml(allTeachers, isSub, qs) {
    var m = zheshiMatch(allTeachers);
    var h = '<p class="tch-status-hint tch-zs-bar muted">';
    if (!m.total) {
      h += '总部教师（哲师校区排课）名单尚未抓到：到「课程表 → 校区：哲师校区 → 同步抓取」后，这里会显示与花名册的匹配账。集团岗位不归属校区，总部教师统一在哲师校区排课。';
      h += '</p>';
      return h;
    }
    // 已在册的教研部教师中，有多少人在泉山校区也有课（协校代课）
    var substNames = [];
    (allTeachers || []).forEach(function(t) {
      if (deptOf(t) === ZHESHI_DEPT && qs && qs[String(t.name || '').trim()]) substNames.push(t.name);
    });
    h += '哲师校区课表 <b>' + m.total + '</b> 人（总部教师）：已归入教研部 <b>' + m.inDept + '</b>'
      + ' · 待归入 <b>' + m.pending.length + '</b>'
      + ' · 其中在<b>泉山代课</b> <b>' + substNames.length + '</b> 人'
      + (substNames.length ? '（' + esc(substNames.slice(0, 5).join('、')) + (substNames.length > 5 ? ' 等' : '') + '）' : '');
    if (m.missing.length) {
      h += ' · 课表中有 <b>' + m.missing.length + '</b> 个姓名在花名册里找不到（' + esc(m.missing.slice(0, 5).join('、')) + (m.missing.length > 5 ? ' 等' : '') + '），请核对姓名写法';
    }
    if (!isSub && m.pending.length) {
      h += ' <button class="btn btn-secondary btn-xs" onclick="App.views.teachers.assignZheshi()">按哲师校区人员归入（' + m.pending.length + ' 人）</button>';
    }
    h += '</p>';
    return h;
  }

  // 教研部空态引导
  function deptEmptyHtml(allTeachers, isSub) {
    var h = '<div class="card tch-empty-dept">';
    h += '<h3 class="ted-h">' + esc(filterDept) + '暂无教师</h3>';
    if (filterDept === ZHESHI_DEPT) {
      h += '<p class="ted-p">教研部＝<b>集团教研部（总部教师）</b>。集团岗位不归属任何校区，总部教师统一在<b>哲师校区</b>那套系统排课，所以「哲师校区课表人员」就是总部教师名单。归入方式：① 先到「课程表 → 校区：哲师校区」同步抓取，再回到本页点上方提示条里的「按哲师校区人员归入」；② 点击教师行 → 编辑资料 → 改「部门」；③ Excel 批量更新时填写「部门」列。</p>';
      var m = zheshiMatch(allTeachers);
      if (m.total && !m.pending.length) {
        h += '<p class="ted-p muted">哲师校区课表里的 ' + m.total + ' 位教师都已归入教研部，但均为离职或已被移出，故此处无在职人员。</p>';
      } else if (!m.total) {
        h += '<p class="ted-p muted">尚未抓取哲师校区课表，暂无人员可比对。</p>';
      }
    } else {
      h += '<p class="ted-p">教学部＝<b>泉山校区教学部</b>。部门是人事归属字段，与「学科组」（数学/英语/文综/理综）是两个维度。归属方式：① 点击教师行 → 编辑资料 → 改「部门」；② Excel 批量更新时填写「部门」列一次性归入。</p>';
      h += '<p class="ted-p muted">注意：教研部（总部）教师也会在泉山协校代课，所以「出现在泉山课表」不能用来判断谁属于教学部。</p>';
    }
    if (!isSub) h += '<p class="ted-p muted">部门字段上线前的老数据未标注部门，统一按「教学部」统计。</p>';
    h += '</div>';
    return h;
  }

  // 一键把「哲师校区课表里出现、但还没归入教研部」的教师改成教研部（二次确认，列出将改动的人）
  function assignZheshi() {
    if (App.isSub()) { App.util.toast('子工作台只读，不可修改教师部门', 'warn'); return; }
    var m = zheshiMatch(getTeachers());
    if (!m.total) { App.util.toast('尚未抓取哲师校区课表，无法比对人员', 'warn'); return; }
    if (!m.pending.length) { App.util.toast('哲师校区人员已全部归入教研部', 'ok'); return; }
    var names = m.pending.slice(0, 8).map(function(t) { return t.name; }).join('、');
    if (m.pending.length > 8) names += ' 等';
    if (!window.confirm('将以下 ' + m.pending.length + ' 位教师（哲师校区课表人员）的部门改为「' + ZHESHI_DEPT + '」？\n\n' + names
      + '\n\n只改动「部门」字段，其它资料不变，之后可逐个再改。' + (m.missing.length ? '\n\n另有 ' + m.missing.length + ' 个课表姓名在花名册中找不到：' + m.missing.join('、') : ''))) return;
    var ids = {};
    m.pending.forEach(function(t) { ids[t.id] = 1; });
    var teachers = localTeachers().slice().map(function(t) {
      return ids[t.id] ? Object.assign({}, t, { dept: ZHESHI_DEPT }) : t;
    });
    App.store.set('teachers', teachers);
    App.util.toast('已将 ' + m.pending.length + ' 位哲师校区教师归入' + ZHESHI_DEPT, 'ok');
    render();
  }

  // 编辑弹窗：状态下拉联动「离职信息」显隐
  function onStatusChange(val) {
    var wrap = document.getElementById('ed-leave-wrap');
    if (wrap) wrap.style.display = (val === 'left') ? '' : 'none';
    // 状态切换时同步 statusFrom 默认值：离职→离职日期；其它→入职日期
    var sf = document.getElementById('ed-statusfrom');
    if (sf) {
      var leftAt = (document.getElementById('ed-leftat') || {}).value || '';
      var entry = (document.getElementById('ed-entry') || {}).value || '';
      sf.value = (val === 'left' && leftAt) ? leftAt : entry;
    }
  }

  // 离职教师专属表格：留存基础信息 + 离职时间 + 原因 + 历史待办入口
  function renderLeaveTable(list, isSub) {
    var colCount = isSub ? 8 : 11;
    var html = '';
    html += '<div class="card table-card">';
    html += '<table class="teacher-table leave-table">';
    html += '<thead><tr>';
    html += '<th style="width:36px">#</th>';
    html += '<th style="width:84px">姓名</th>';
    html += '<th style="width:70px">学科组</th>';
    html += '<th style="width:56px">岗位</th>';
    html += '<th style="width:92px">入职日期</th>';
    html += '<th style="width:80px">工龄</th>';
    if (!isSub) {
      html += '<th style="width:120px">毕业院校</th>';
      html += '<th style="width:64px">学历</th>';
      html += '<th style="width:96px">专业</th>';
    }
    html += '<th style="width:104px">离职时间</th>';
    html += '<th>离职原因</th>';
    html += '<th style="width:108px">历史待办</th>';
    html += '</tr></thead><tbody>';
    if (!list.length) {
      html += '<tr><td colspan="' + colCount + '" class="empty-row">暂无离职教师</td></tr>';
    } else {
      list.forEach(function(t, i) {
        var sc = SUBJECT_COLORS[canonSubject(t.subjectGroup)] || '#888';
        var certs = (t.certificates || []).map(function(c) { return '<span class="cert-chip">' + esc(c) + '</span>'; }).join('');
        var certHtml = certs ? '<span class="certs">' + certs + '</span>' : '<span class="muted">—</span>';
        var posBadge = '<span class="pos-badge" title="' + esc(posName(t.positionCode)) + '">' + esc(t.positionCode || '—') + '</span>';
        var rowClick = App.isSub() ? '' : ' style="cursor:pointer" onclick="App.views.teachers.openEdit(\'' + App.util.escapeAttr(t.id) + '\')" title="点击编辑留存信息"';
        html += '<tr class="row-leave-view"' + rowClick + '>';
        html += '<td class="mono muted">' + (i + 1) + '</td>';
        html += '<td class="name-cell"><span class="name-status status-left"><span class="ns-glyph">■</span><strong class="ns-name">' + esc(t.name) + '</strong></span></td>';
        html += '<td><span class="dot" style="background:' + sc + ';margin-right:4px"></span>' + esc(t.subjectGroup) + '</td>';
        html += '<td>' + posBadge + '</td>';
        html += '<td class="mono">' + esc(t.entryDate || '—') + '</td>';
        html += '<td class="mono">' + App.util.workAge(t.entryDate) + '</td>';
        if (!isSub) {
          html += '<td class="school-cell">' + esc(t.school || '—') + '</td>';
          html += '<td>' + esc(t.degree || '—') + '</td>';
          html += '<td class="major-cell">' + esc(t.major || '—') + '</td>';
        }
        html += '<td class="mono leave-at">' + esc(t.leftAt || '—') + '</td>';
        html += '<td class="leave-reason">' + esc(t.leaveReason || '—') + '</td>';
        html += '<td><button class="btn btn-secondary btn-xs" onclick="App.views.teachers.openHistory(\'' + App.util.escapeAttr(t.id) + '\')">查看历史待办</button></td>';
        html += '</tr>';
      });
    }
    html += '</tbody></table>';
    html += '</div>';
    return html;
  }

  // 统一任务来源：主台取整档 tasks；子台取合并视图（权限过滤后）任务
  function allTasks() {
    if (App.isSub() && App.subContext && App.subContext.mergedTasks) return App.subContext.mergedTasks() || [];
    var vd = App.viewData() || {};
    return vd.tasks || App.store.get('tasks') || [];
  }

  // 聚合某教师的历史关联：里程碑记录 + 关联待办（精确 teacherId 匹配 + assignee 名称匹配，去重）
  function teacherHistory(tId) {
    var vd = App.viewData() || {};
    var tasks = allTasks();
    var ms = vd.teacherMilestones || App.store.get('teacherMilestones') || [];
    var allTeachers = (localTeachers() || []).concat((vd.teachers || []));
    var t = null;
    for (var i = 0; i < allTeachers.length; i++) { if (allTeachers[i] && allTeachers[i].id === tId) { t = allTeachers[i]; break; } }
    var name = t ? t.name : '';
    var seen = {};
    var linked = [];
    tasks.forEach(function(x) {
      if (!x || !x.id) return;
      if (x.teacherId === tId) { if (!seen[x.id]) { seen[x.id] = 1; linked.push(x); } }
      else if (name && x.assignee === name) { if (!seen[x.id]) { seen[x.id] = 1; linked.push(x); } }
    });
    var milestones = (ms || []).filter(function(m) { return m && m.teacherId === tId; });
    return { name: name, tasks: linked, milestones: milestones };
  }

  // 历史待办弹窗：分两段展示里程碑历史与关联待办
  function openHistory(tId) {
    var h = teacherHistory(tId);
    var html = '';
    html += '<div class="hist-block">';
    html += '<h4 class="hist-h">发展提醒 / 里程碑历史（' + h.milestones.length + '）</h4>';
    if (!h.milestones.length) {
      html += '<p class="muted">无记录</p>';
    } else {
      html += '<table class="preview-table hist-table"><thead><tr><th>类型</th><th>标题</th><th>状态</th><th>负责人</th><th>截止</th></tr></thead><tbody>';
      h.milestones.forEach(function(m) {
        html += '<tr><td>' + esc(m.type || '—') + '</td><td>' + esc(m.title || '—') + '</td><td>' + (m.status === 'done' ? '已完成' : '进行中') + '</td><td>' + esc(m.owner || '—') + '</td><td class="mono">' + esc(m.dueDate || '—') + '</td></tr>';
      });
      html += '</tbody></table>';
    }
    html += '</div>';
    html += '<div class="hist-block">';
    html += '<h4 class="hist-h">关联待办（' + h.tasks.length + '，含已完成）</h4>';
    if (!h.tasks.length) {
      html += '<p class="muted">无关联待办</p>';
    } else {
      html += '<table class="preview-table hist-table"><thead><tr><th>标题</th><th>状态</th><th>来源</th><th>负责人</th><th>截止</th></tr></thead><tbody>';
      h.tasks.forEach(function(x) {
        var src = x.source === 'teacher-milestone' ? '🎯 里程碑' : (x.source === 'timeline' ? '⏱ 时间轴' : (x.source === 'paste' ? '📋 粘贴' : (x.source === 'sub' ? '子台' : '手动')));
        html += '<tr><td>' + esc(x.title || '—') + '</td><td>' + (x.status === 'done' ? '已完成' : '待办') + '</td><td>' + src + '</td><td>' + esc(x.assignee || '—') + '</td><td class="mono">' + esc(x.dueDate || '—') + '</td></tr>';
      });
      html += '</tbody></table>';
    }
    html += '</div>';
    App.util.modal({ title: '历史待办 · ' + esc(h.name), content: html, confirmText: '关闭', onConfirm: function(c) { c(); } });
  }

  /* ---------- 学历行内编辑 ---------- */
  function startDegreeEdit(id, ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation(); // 阻止冒泡触发行编辑弹窗
    if (degEditId === id) return; // 已在该单元格编辑中
    degEditId = id;
    render();
    var sel = document.getElementById('deg-select');
    if (sel && sel.focus) { try { sel.focus(); } catch (e) {} }
  }

  function commitDegreeEdit(id, val) {
    if (degEditId !== id) return;
    degEditId = null;
    val = normDegree(val);
    var teachers = localTeachers().slice();
    var idx = teachers.findIndex(function(t) { return t.id === id; });
    if (idx < 0) { render(); return; }
    var old = teachers[idx].degree || '';
    if (old === val) { render(); return; } // 未变化，仅退出编辑态
    teachers[idx] = Object.assign({}, teachers[idx], { degree: val });
    App.store.set('teachers', teachers);
    App.util.toast('学历已保存：' + (val || '（空）'), 'ok');
    render();
  }

  function cancelDegreeEdit() {
    if (degEditId == null) return;
    degEditId = null;
    render(); // 数据未改动，重绘即恢复原文本
  }

  function degreeKeydown(e) {
    if (e && e.key === 'Escape') cancelDegreeEdit();
  }

  /* ---------- 点击编辑教师资料 / 新建教师 ---------- */
  function openEdit(id) {
    if (App.isSub()) { App.util.toast('子工作台只读，不可编辑教师资料', 'warn'); return; }
    var isNew = !id;
    var t = isNew ? null : getTeachers().find(function(x) { return x.id === id; });
    if (!isNew && !t) { App.util.toast('未找到该教师', 'bad'); return; }
    edId = isNew ? null : id;
    edTags = isNew ? [] : (t.tags || []).slice();

    var v = function(field, def) { return isNew ? (def || '') : (t[field] == null ? (def || '') : t[field]); };
    var sel = function(field, val) { return (!isNew && t[field] === val) ? ' selected' : ''; };

    var html = '';
    html += '<div class="ed-form">';
    html += '<div class="ed-row">';
    html += '<div class="ed-field"><label>姓名 <span class="req">*</span></label><input class="form-input" id="ed-name" value="' + esc(v('name')) + '"></div>';
    // 部门（决定该教师归入哪个板块）；新建时默认=当前所在板块
    var curDept = isNew ? filterDept : deptOf(t);
    html += '<div class="ed-field"><label>部门 <span class="req">*</span></label><select class="form-input" id="ed-dept">';
    DEPTS.forEach(function(d) {
      html += '<option value="' + d + '"' + (curDept === d ? ' selected' : '') + '>' + (DEPT_LABEL[d] || d) + '</option>';
    });
    if (DEPTS.indexOf(curDept) < 0) {
      html += '<option value="' + esc(curDept) + '" selected>' + esc(curDept) + '（原值）</option>';
    }
    html += '</select></div>';
    html += '</div>';
    html += '<div class="ed-row">';
    html += '<div class="ed-field"><label>学科组 <span class="req">*</span></label><select class="form-input" id="ed-subject">';
    SUBJECT_GROUPS.forEach(function(sg) {
      html += '<option value="' + sg + '"' + sel('subjectGroup', sg) + '>' + sg + '</option>';
    });
    html += '</select></div>';
    html += '<div class="ed-field"><label>岗位</label><select class="form-input" id="ed-pos">';
    Object.keys(POSITION_CODEBOOK).forEach(function(code) {
      html += '<option value="' + code + '"' + sel('positionCode', code) + '>' + code + ' · ' + POSITION_CODEBOOK[code] + '</option>';
    });
    if (!isNew && t.positionCode && !POSITION_CODEBOOK[t.positionCode]) {
      html += '<option value="' + esc(t.positionCode) + '" selected>' + esc(t.positionCode) + '（未知）</option>';
    }
    html += '</select></div>';
    html += '</div>';
    html += '<div class="ed-row">';
    html += '<div class="ed-field"><label>入职日期</label><input class="form-input" type="date" id="ed-entry" value="' + esc(v('entryDate')) + '"></div>';
    // 在职状态（结构化字段，单一事实来源）
    var stV = isNew ? 'active' : (t.status || statusOf(t));
    html += '<div class="ed-field"><label>在职状态</label><select class="form-input" id="ed-status" onchange="App.views.teachers.onStatusChange(this.value)">';
    [['active', '在职'], ['pending', '待离职'], ['left', '离职']].forEach(function(o) {
      html += '<option value="' + o[0] + '"' + (stV === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
    });
    html += '</select></div>';
    html += '</div>';
    var showLeave = (stV === 'left');
    html += '<div class="ed-row" id="ed-leave-wrap"' + (showLeave ? '' : ' style="display:none"') + '>';
    html += '<div class="ed-field"><label>离职日期</label><input class="form-input" type="date" id="ed-leftat" value="' + esc(isNew ? '' : (t.leftAt || '')) + '"></div>';
    html += '<div class="ed-field" style="flex:1"><label>离职原因</label><input class="form-input" id="ed-leavereason" value="' + esc(isNew ? '' : (t.leaveReason || '')) + '"></div>';
    html += '</div>';
    // 状态生效日期（按 week_end 时点判定在职的基准；默认=入职日）
    html += '<div class="ed-row">';
    html += '<div class="ed-field"><label>状态生效日期</label><input class="form-input" type="date" id="ed-statusfrom" value="' + esc(isNew ? '' : (t.statusFrom || t.entryDate || '')) + '"></div>';
    html += '<div class="ed-field" style="flex:1"><span style="font-size:12px;color:var(--text-muted)">状态从该日起生效，用于按周自动判定「在职」参与课次统计（默认=入职日）</span></div>';
    html += '</div>';
    if (!App.isSub()) {
      html += '<div class="ed-row">';
      html += '<div class="ed-field"><label>毕业院校</label><input class="form-input" id="ed-school" value="' + esc(v('school')) + '"></div>';
      html += '<div class="ed-field"><label>学历</label><select class="form-input" id="ed-degree">';
      html += '<option value=""' + (isNew || !t.degree ? ' selected' : '') + '>未填写</option>';
      DEGREE_OPTIONS.forEach(function(d) {
        html += '<option value="' + d + '"' + sel('degree', d) + '>' + d + '</option>';
      });
      if (!isNew && t.degree && DEGREE_OPTIONS.indexOf(t.degree) < 0) {
        html += '<option value="' + esc(t.degree) + '" selected>' + esc(t.degree) + '（原值）</option>';
      }
      html += '</select></div>';
      html += '<div class="ed-field"><label>专业</label><input class="form-input" id="ed-major" value="' + esc(v('major')) + '"></div>';
      html += '</div>';
    }
    html += '<div class="ed-field"><label>证书（用 、或 , 分隔多个）</label><input class="form-input" id="ed-certs" value="' + esc((isNew ? [] : (t.certificates || [])).join('、')) + '"></div>';
    html += '<div class="ed-field"><label>标签（点击添加/移除，可输入自定义标签后回车）</label><div class="ed-tags" id="ed-tags-wrap"></div></div>';
    html += '</div>';

    App.util.modal({
      title: isNew ? '新建教师' : '编辑教师 · ' + t.name,
      content: html,
      confirmText: isNew ? '创建' : '保存',
      onConfirm: function(close) { saveEdit(close); },
      onDelete: isNew ? null : function(close) { deleteTeacher(close); },
      deleteText: '删除'
    });

    renderTagChips();
  }

  // 新建教师入口
  function addTeacher() { openEdit(null); }

  function renderTagChips() {
    var wrap = document.getElementById('ed-tags-wrap');
    if (!wrap) return;
    var h = '';
    // 已选标签（点击移除）
    edTags.forEach(function(tag) {
      var c = TAG_COLORS[tag] || '#7C3AED';
      h += '<span class="tag-chip sel" style="background:' + c + '1a;color:' + c + ';border:1px solid ' + c + '55" onclick="App.views.teachers.removeTag(\'' + App.util.escapeAttr(tag) + '\')">' + esc(tag) + ' ×</span>';
    });
    // 可选标签（点击添加）
    TAG_PALETTE.forEach(function(tag) {
      if (edTags.indexOf(tag) < 0) {
        var c = TAG_COLORS[tag] || '#7C3AED';
        h += '<span class="tag-chip add" style="color:' + c + ';border:1px dashed ' + c + '66" onclick="App.views.teachers.addTag(\'' + App.util.escapeAttr(tag) + '\')">+ ' + esc(tag) + '</span>';
      }
    });
    h += '<input type="text" class="form-input form-input-sm" id="ed-tag-custom" style="width:110px" placeholder="自定义标签…" onkeydown="App.views.teachers.onTagKey(event)">';
    wrap.innerHTML = h;
  }

  // 标签消毒：剥离引号/尖括号/反引号/反斜杠（onclick 单引号拼接安全），压缩空白并限长
  function sanitizeTag(s) {
    return String(s || '')
      .replace(/['"\\<>`]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 12);
  }

  function addTag(tag) {
    tag = sanitizeTag(tag);
    if (!tag) return;
    if (edTags.indexOf(tag) < 0) edTags.push(tag);
    renderTagChips();
  }
  function removeTag(tag) {
    edTags = edTags.filter(function(x) { return x !== tag; });
    renderTagChips();
  }
  function onTagKey(e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    var input = document.getElementById('ed-tag-custom');
    if (!input) return;
    addTag(input.value);
    input.value = '';
  }

  function saveEdit(close) {
    var name = (document.getElementById('ed-name') || {}).value || '';
    var dept = normDept((document.getElementById('ed-dept') || {}).value || '') || DEFAULT_DEPT;
    var subjectGroup = (document.getElementById('ed-subject') || {}).value || '';
    var positionCode = (document.getElementById('ed-pos') || {}).value || '';
    var entryDate = (document.getElementById('ed-entry') || {}).value || '';
    var school = (document.getElementById('ed-school') || {}).value || '';
    var degree = (document.getElementById('ed-degree') || {}).value || '';
    var major = (document.getElementById('ed-major') || {}).value || '';
    var certsRaw = (document.getElementById('ed-certs') || {}).value || '';
    var status = (document.getElementById('ed-status') || {}).value || 'active';
    var leftAt = (document.getElementById('ed-leftat') || {}).value || '';
    var leaveReason = (document.getElementById('ed-leavereason') || {}).value || '';
    if (status !== 'left') { leftAt = ''; leaveReason = ''; } // 非离职状态清空离职信息
    var statusFrom = (document.getElementById('ed-statusfrom') || {}).value || '';
    if (!statusFrom) statusFrom = entryDate; // 兜底：空则取入职日（按周判定在职的基准）

    // 校验：姓名 + 学科组为必填项（部门有默认值，不阻塞保存）
    if (!name.trim() || !subjectGroup) {
      App.util.toast('姓名和学科组不能为空', 'bad');
      return;
    }
    var keyOf = function(t) { return (t.name || '').trim() + '||' + (t.subjectGroup || ''); };
    var newKey = name.trim() + '||' + subjectGroup;

    try {
      var teachers = localTeachers().slice();
      if (edId == null) {
        // 新建：查重（姓名 + 学科组 已存在则阻止，避免产生重复主键）
        if (teachers.some(function(t) { return keyOf(t) === newKey; })) {
          App.util.toast('已存在同名同学科组的教师，请直接编辑该记录', 'bad');
          return;
        }
        var rec = {
          id: App.store.uid('tr'),
          name: name.trim(),
          subjectGroup: subjectGroup,
          dept: dept,
          positionCode: positionCode,
          entryDate: entryDate,
          school: school.trim(),
          degree: degree,
          major: major.trim(),
          certificates: splitCerts(certsRaw),
          tags: edTags.slice(),
          status: status,
          statusFrom: statusFrom,
          leftAt: leftAt,
          leaveReason: leaveReason
        };
        teachers.push(rec);
        App.store.set('teachers', teachers);
        close();
        App.util.toast('已新建教师：' + name.trim() + '（' + subjectGroup + '）', 'ok');
        render();
      } else {
        var idx = teachers.findIndex(function(t) { return t.id === edId; });
        if (idx < 0) { close(); return; }
        // 编辑：查重（排除自身）
        if (teachers.some(function(t) { return t.id !== edId && keyOf(t) === newKey; })) {
          App.util.toast('已存在同名同学科组的教师，请调整姓名或学科组', 'bad');
          return;
        }
        var prevDept = deptOf(teachers[idx]);
        teachers[idx] = Object.assign({}, teachers[idx], {
          name: name.trim(),
          subjectGroup: subjectGroup,
          dept: dept,
          positionCode: positionCode,
          entryDate: entryDate,
          school: school.trim(),
          degree: degree,
          major: major.trim(),
          certificates: splitCerts(certsRaw),
          tags: edTags.slice(),
          status: status,
          statusFrom: statusFrom,
          leftAt: leftAt,
          leaveReason: leaveReason
        });
        App.store.set('teachers', teachers);
        close();
        // 跨部门移动：当前板块里该教师会消失，必须明确告知，否则会被当成“编辑后不见了”
        if (prevDept !== dept) {
          App.util.toast('已保存：' + name.trim() + ' 已从' + prevDept + '移至' + dept + '（切换上方板块可见）', 'ok');
          render();
          return;
        }
        App.util.toast('已保存', 'ok');
        render();
        return;
      }
    } catch (err) {
      App.util.toast('保存失败：' + (err && err.message ? err.message : err), 'bad');
    }
  }

  function deleteTeacher(close) {
    var t = getTeachers().find(function(x) { return x.id === edId; });
    if (!t) { close(); return; }
    doDelete(t, close);
  }

  // 按教师 ID（内部 id，形如 tr-03）删除；兼容「姓名｜学科组」作为人类可读标识
  // 注：本系统以「姓名 + 学科组」为主键（无工号字段，遵循既有约定），删除键即内部教师 ID
  function deleteTeacherById(idOrKey, done) {
    if (idOrKey == null) { App.util.toast('请提供教师 ID 或标识', 'bad'); return false; }
    var teachers = localTeachers();
    var t = teachers.find(function(x) {
      if (x.id === idOrKey) return true;
      return (x.name + '｜' + x.subjectGroup) === idOrKey;
    });
    if (!t) { App.util.toast('未找到该教师（ID 或标识无效）', 'bad'); return false; }
    doDelete(t, done);
    return true;
  }

  // 统一的删除执行 + 删除前确认 + 结果反馈（权限控制：破坏性操作须二次确认）
  function doDelete(t, done) {
    var ok = window.confirm('确定删除教师「' + t.name + '（' + t.subjectGroup + '）」？\n教师 ID：' + t.id + '\n此操作不可撤销。');
    if (!ok) return;
    try {
      App.store.set('teachers', getTeachers().filter(function(x) { return x.id !== t.id; }));
      if (typeof done === 'function') done();
      App.util.toast('已删除教师：' + t.name + '（' + t.subjectGroup + '）', 'ok');
      render();
    } catch (err) {
      App.util.toast('删除失败：' + (err && err.message ? err.message : err), 'bad');
    }
  }

  // ---------- Excel 解析 → 预览 ----------
  function handleFile(input) {
    var file = input.files && input.files[0];
    if (!file) return;
    input.value = ''; // 允许重复选同文件
    var reader = new FileReader();
    reader.onload = function(e) {
      try {
        var data = new Uint8Array(e.target.result);
        var wb = XLSX.read(data, { type: 'array', cellDates: true });
        var ws = wb.Sheets[wb.SheetNames[0]];
        if (!ws) { App.util.toast('未找到工作表', 'bad'); return; }
        var rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null }) || [];
        if (rows.length < 2) { App.util.toast('表格无数据行', 'bad'); return; }
        var headerRow = (rows[0] || []).map(function(c) { return c == null ? '' : String(c).trim(); });
        var colIdx = resolveColumns(headerRow);
        var parsed = [];
        for (var ri = 1; ri < rows.length; ri++) {
          var row = rows[ri];
          if (!row || row.every(function(c) { return c == null || String(c).trim() === ''; })) continue;
          var name = cellVal(row, colIdx.name);
          var subjectGroup = cellVal(row, colIdx.subjectGroup);
          // 部门列：无该列→undefined（不覆盖已有部门）；填了非部门值（如误填学科组）→当作学科组兜底，不当部门
          var deptRaw = cellVal(row, colIdx.dept);
          var deptVal = colIdx.dept == null ? undefined : normDept(deptRaw);
          if (deptVal && DEPTS.indexOf(deptVal) < 0) {
            if (!subjectGroup && SUBJECT_GROUPS.indexOf(canonSubject(deptVal)) >= 0) subjectGroup = deptVal;
            deptVal = ''; // 无法识别的部门值不写入，避免教师被归到第三栏而“消失”
          }
          if (!name || !subjectGroup) { parsed.push({ _skip: true, _reason: '缺姓名或学科组', row: ri + 1, name: name || '', subjectGroup: subjectGroup || '' }); continue; }
          parsed.push({
            name: String(name).trim(),
            subjectGroup: String(subjectGroup).trim(),
            dept: deptVal, // undefined=不覆盖；''=留空则保持原值（新增时按教学部）
            positionCode: normPos(cellVal(row, colIdx.positionCode)),
            entryDate: parseEntryDate(cellVal(row, colIdx.entryDate)),
            school: (cellVal(row, colIdx.school) || '').toString().trim(),
            degree: colIdx.degree == null ? undefined : normDegree(cellVal(row, colIdx.degree)), // 无学历列→undefined（不覆盖已有值）
            major: (cellVal(row, colIdx.major) || '').toString().trim(),
            certificates: splitCerts(cellVal(row, colIdx.certificates)),
            row: ri + 1
          });
        }
        showPreview(parsed);
      } catch (err) {
        App.util.toast('解析失败：' + (err.message || err), 'bad');
      }
    };
    reader.onerror = function() { App.util.toast('文件读取失败', 'bad'); };
    reader.readAsArrayBuffer(file);
  }

  function cellVal(row, idx) { return (idx == null || idx < 0) ? null : (row[idx] == null ? null : row[idx]); }

  // 表头别名 → 字段列下标
  // 注：一列只能映射到一个字段（used 去重），避免「所属部门（学科组）」这类复合表头
  // 同时被「学科组」和「部门」抢走
  function resolveColumns(headerRow) {
    var map = { name: null, subjectGroup: null, dept: null, positionCode: null, entryDate: null, school: null, degree: null, major: null, certificates: null };
    var used = {};
    Object.keys(HEADER_MAP).forEach(function(field) {
      for (var i = 0; i < headerRow.length; i++) {
        var h = headerRow[i];
        if (!h || used[i]) continue;
        if (HEADER_MAP[field].some(function(alias) { return h.indexOf(alias) >= 0; })) {
          if (map[field] === null) { map[field] = i; used[i] = 1; }
          break;
        }
      }
    });
    return map;
  }

  // 计算差异
  function diffRows(parsed) {
    var existing = localTeachers();
    var keyOf = function(t) { return (t.name || '') + '||' + (t.subjectGroup || ''); };
    var index = {};
    existing.forEach(function(t, i) { index[keyOf(t)] = i; });
    var actions = [];
    parsed.forEach(function(p) {
      if (p._skip) { actions.push({ action: 'skip', reason: p._reason, p: p }); return; }
      var k = keyOf(p);
      if (index[k] != null) {
        actions.push({ action: 'update', idx: index[k], p: p, old: existing[index[k]] });
      } else {
        actions.push({ action: 'add', p: p });
      }
    });
    return actions;
  }

  function showPreview(parsed) {
    var actions = diffRows(parsed);
    var counts = { add: 0, update: 0, skip: 0 };
    actions.forEach(function(a) { counts[a.action]++; });

    if (counts.add + counts.update === 0) {
      App.util.toast('没有可导入的数据（' + counts.skip + ' 行被跳过）', 'bad');
      return;
    }

    var html = '';
    html += '<div class="preview-summary">';
    html += '<span class="ps-add">新增 <b>' + counts.add + '</b></span>';
    html += '<span class="ps-update">更新 <b>' + counts.update + '</b></span>';
    if (counts.skip) html += '<span class="ps-skip">跳过 <b>' + counts.skip + '</b></span>';
    html += '</div>';
    html += '<div class="preview-note muted">按「姓名 + 学科组」识别：已存在→更新，不存在→新增。确认后将立即生效。表格无「部门」列时，已有教师的部门保持不变。</div>';
    html += '<table class="preview-table"><thead><tr><th>#</th><th>姓名</th><th>部门</th><th>学科组</th><th>岗位</th><th>入职</th><th>动作</th></tr></thead><tbody>';
    actions.forEach(function(a, i) {
      var p = a.p || {};
      var cls = a.action;
      var label = a.action === 'add' ? '新增' : (a.action === 'update' ? '更新' : '跳过');
      if (a.action === 'skip') label += '<br><small class="muted">' + esc(a.reason || '') + '</small>';
      var posWarn = (p.positionCode && !POSITION_CODEBOOK[p.positionCode]) ? ' <small class="warn">未知岗位</small>' : '';
      // 部门预览：新增看 Excel 值（缺省教学部）；更新看 Excel 值，若无该列则显示原部门（不变）
      var deptShown = p.dept || (a.action === 'update' ? deptOf(a.old) : DEFAULT_DEPT);
      var deptChanged = (a.action === 'update' && p.dept && p.dept !== deptOf(a.old));
      html += '<tr class="row-' + cls + '">';
      html += '<td class="mono muted">' + (i + 1) + '</td>';
      html += '<td>' + esc(p.name) + '</td>';
      html += '<td>' + esc(deptShown) + (deptChanged ? ' <small class="warn">部门变动</small>' : '') + '</td>';
      html += '<td>' + esc(p.subjectGroup) + '</td>';
      html += '<td>' + esc(p.positionCode || '—') + posWarn + '</td>';
      html += '<td class="mono">' + esc(p.entryDate || '—') + '</td>';
      html += '<td><span class="action-tag at-' + cls + '">' + label + '</span></td>';
      html += '</tr>';
    });
    html += '</tbody></table>';

    App.util.modal({
      title: '确认批量更新教师信息',
      content: html,
      confirmText: '确认导入（新增 ' + counts.add + ' · 更新 ' + counts.update + '）',
      onConfirm: function(close) {
        applyUpsert(actions);
        close();
        App.util.toast('已更新：新增 ' + counts.add + ' · 更新 ' + counts.update, 'ok');
        render();
      }
    });
  }

  function applyUpsert(actions) {
    var teachers = localTeachers().slice();
    actions.forEach(function(a) {
      if (a.action === 'skip') return;
      var p = a.p;
      var rec = {
        name: p.name,
        subjectGroup: p.subjectGroup,
        positionCode: p.positionCode,
        entryDate: p.entryDate,
        school: p.school,
        major: p.major,
        certificates: p.certificates
      };
      // 学历：仅当 Excel 提供了学历列才写入（undefined 时不覆盖/不新增键）
      if (p.degree !== undefined) rec.degree = p.degree;
      // 部门：仅在 Excel 填了可识别值时才写入（undefined/'' 都不覆盖，避免误把教研部老师并回教学部）
      if (p.dept) rec.dept = p.dept;
      if (a.action === 'update') {
        var old = teachers[a.idx];
        rec.id = old.id; // 保留原 id
        teachers[a.idx] = Object.assign({}, old, rec); // tags 等未提供字段保留原值
      } else {
        rec.id = App.store.uid('tr');
        rec.dept = p.dept || DEFAULT_DEPT; // 新增默认教学部
        rec.tags = []; // Excel 导入默认无标签（在职）
        rec.status = 'active'; // Excel 批量导入均为在职
        rec.statusFrom = p.entryDate || ''; // 状态生效=入职日（按周判定在职基准）
        teachers.push(rec);
      }
    });
    App.store.set('teachers', teachers);
  }

  // ---------- 下载标准模板 ----------
  function downloadTemplate() {
    var wb = XLSX.utils.book_new();
    var header = ['姓名', '部门', '学科组', '岗位', '入职日期', '毕业院校', '学历', '专业', '证书'];
    var sample = ['王静静', '教学部', '数学', 'DOST', '2022-08-16', '安徽农业大学', '硕士', '农业工程', '初中数学、高中生物'];
    var blank = ['', '', '', '', '', '', '', '', ''];
    var tipRow = ['', '（部门仅填 教学部 / 教研部；教研部＝集团总部，在哲师校区排课）', '', '（岗位可填编码或中文全称，见"岗位编码"表；学历仅填 本科 / 硕士）', '', '', '', '', ''];
    var aoa = [header, sample, blank, tipRow];
    var ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 10 }, { wch: 9 }, { wch: 10 }, { wch: 10 }, { wch: 14 }, { wch: 26 }, { wch: 8 }, { wch: 18 }, { wch: 30 }];
    XLSX.utils.book_append_sheet(wb, ws, '教师信息');

    // 岗位编码对照表
    var cbAoa = [['编码', '中文全称']];
    Object.keys(POSITION_CODEBOOK).forEach(function(code) { cbAoa.push([code, POSITION_CODEBOOK[code]]); });
    var cbWs = XLSX.utils.aoa_to_sheet(cbAoa);
    cbWs['!cols'] = [{ wch: 10 }, { wch: 18 }];
    XLSX.utils.book_append_sheet(wb, cbWs, '岗位编码');

    XLSX.writeFile(wb, '教师信息模板_' + App.util.formatDate(new Date(), 'YYYYMMDD') + '.xlsx');
    App.util.toast('模板已下载', 'ok');
  }

  // ---------- 路由 ----------
  App.router.register('/teachers', function() { render(); });

  // ---------- 公共 API ----------
  App.views = App.views || {};
  App.views.teachers = {
    render: render,
    onFilterChange: onFilterChange,
    onSearchChange: onSearchChange,
    setStatusTab: setStatusTab,
    setDept: setDept,
    assignZheshi: assignZheshi,
    zheshiMatch: zheshiMatch,
    zheshiNames: zheshiNames,
    quanshanNames: quanshanNames,
    deptOf: deptOf,
    normDept: normDept,
    onStatusChange: onStatusChange,
    teacherHistory: teacherHistory,
    openHistory: openHistory,
    handleFile: handleFile,
    downloadTemplate: downloadTemplate,
    addTeacher: addTeacher,
    openEdit: openEdit,
    saveEdit: saveEdit,
    deleteTeacher: deleteTeacher,
    deleteTeacherById: deleteTeacherById,
    addTag: addTag,
    removeTag: removeTag,
    onTagKey: onTagKey,
    startDegreeEdit: startDegreeEdit,
    commitDegreeEdit: commitDegreeEdit,
    cancelDegreeEdit: cancelDegreeEdit,
    degreeKeydown: degreeKeydown
  };

})();
