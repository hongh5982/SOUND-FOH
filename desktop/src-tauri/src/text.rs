//! Korean and English texts for the menus and update messages.

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Lang {
    Ko,
    En,
}

impl Lang {
    pub fn parse(s: &str) -> Option<Lang> {
        match s {
            "ko" => Some(Lang::Ko),
            "en" => Some(Lang::En),
            _ => None,
        }
    }
    /// Until the page reports the language chosen in the app: the OS language.
    pub fn from_os() -> Lang {
        match sys_locale::get_locale() {
            Some(l) if l.to_ascii_lowercase().starts_with("ko") => Lang::Ko,
            _ => Lang::En,
        }
    }
}

#[allow(dead_code)] // some items exist only in the macOS menus
pub struct MenuText {
    pub about: &'static str,
    pub services: &'static str,
    pub hide: &'static str,
    pub hide_others: &'static str,
    pub show_all: &'static str,
    pub quit: &'static str,
    pub edit: &'static str,
    pub undo: &'static str,
    pub redo: &'static str,
    pub cut: &'static str,
    pub copy: &'static str,
    pub paste: &'static str,
    pub select_all: &'static str,
    pub view: &'static str,
    pub reload: &'static str,
    pub fullscreen: &'static str,
    pub devtools: &'static str,
    pub window: &'static str,
    pub minimize: &'static str,
    pub zoom: &'static str,
    pub close: &'static str,
    pub help: &'static str,
    pub check_updates: &'static str,
}

pub fn menu(lang: Lang) -> MenuText {
    match lang {
        Lang::Ko => MenuText {
            about: "SOUND FOH 정보",
            services: "서비스",
            hide: "SOUND FOH 가리기",
            hide_others: "기타 가리기",
            show_all: "모두 보기",
            quit: "SOUND FOH 종료",
            edit: "편집",
            undo: "실행 취소",
            redo: "다시 실행",
            cut: "오려두기",
            copy: "복사",
            paste: "붙여넣기",
            select_all: "전체 선택",
            view: "보기",
            reload: "새로고침",
            fullscreen: "전체 화면",
            devtools: "개발자 도구",
            window: "윈도우",
            minimize: "최소화",
            zoom: "확대/축소",
            close: "창 닫기",
            help: "도움말",
            check_updates: "업데이트 확인…",
        },
        Lang::En => MenuText {
            about: "About SOUND FOH",
            services: "Services",
            hide: "Hide SOUND FOH",
            hide_others: "Hide Others",
            show_all: "Show All",
            quit: "Quit SOUND FOH",
            edit: "Edit",
            undo: "Undo",
            redo: "Redo",
            cut: "Cut",
            copy: "Copy",
            paste: "Paste",
            select_all: "Select All",
            view: "View",
            reload: "Reload",
            fullscreen: "Full Screen",
            devtools: "Developer Tools",
            window: "Window",
            minimize: "Minimize",
            zoom: "Zoom",
            close: "Close Window",
            help: "Help",
            check_updates: "Check for Updates…",
        },
    }
}

pub struct UpdateText {
    pub ready_title: &'static str,
    pub ready: fn(&str) -> String,
    pub ready_detail: &'static str,
    pub restart: &'static str,
    pub later: &'static str,
    pub ok: &'static str,
    pub downloading: fn(&str) -> String,
    pub latest: fn(&str) -> String,
    pub failed: &'static str,
    pub off: &'static str,
}

pub fn update(lang: Lang) -> UpdateText {
    match lang {
        Lang::Ko => UpdateText {
            ready_title: "새 버전 준비됨",
            ready: |v| format!("SOUND FOH {v} 버전을 받았습니다."),
            ready_detail: "지금 다시 시작하면 새 버전으로 바뀝니다. 측정 중이면 \"나중에\"를 누르세요. 다음에 앱을 끌 때 설치됩니다.",
            restart: "지금 다시 시작",
            later: "나중에",
            ok: "확인",
            downloading: |v| format!("SOUND FOH {v} 버전을 받고 있습니다. 다 받으면 다시 알려 드릴게요. 그동안 계속 사용할 수 있습니다."),
            latest: |v| format!("최신 버전입니다 ({v})."),
            failed: "업데이트를 확인하지 못했습니다. 인터넷 연결을 확인하고 나중에 다시 시도해 주세요.",
            off: "이 빌드에서는 자동 업데이트가 꺼져 있습니다. 새 버전은 GitHub Releases에서 받으세요.",
        },
        Lang::En => UpdateText {
            ready_title: "New version ready",
            ready: |v| format!("SOUND FOH {v} has been downloaded."),
            ready_detail: "Restart now to switch to the new version. If you are measuring, choose \"Later\": it will be installed the next time you quit the app.",
            restart: "Restart Now",
            later: "Later",
            ok: "OK",
            downloading: |v| format!("Downloading SOUND FOH {v}. You will be asked when it is ready; you can keep using the app meanwhile."),
            latest: |v| format!("You have the latest version ({v})."),
            failed: "Could not check for updates. Check your internet connection and try again later.",
            off: "Automatic updates are off in this build. Get new versions from GitHub Releases.",
        },
    }
}
