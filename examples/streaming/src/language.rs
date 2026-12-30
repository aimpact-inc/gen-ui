use nsh_core::prelude::*;

/// The language of the offline demo.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    En,
    Zh,
}

impl Language {
    /// `?lang=en` or `?lang=zh` in the page's address, which a site that frames the demo sets, else the
    /// device's language, with English for every one but Chinese.
    pub async fn preferred() -> Self {
        let device = locale();
        let address = app_url().await;
        Self::of(address.as_deref(), device.language())
    }

    fn of(address: Option<&str>, device: &str) -> Self {
        let asked = address
            .and_then(|url| url.split('#').next()?.split_once('?'))
            .and_then(|(_, query)| query.split('&').find_map(|pair| pair.strip_prefix("lang=")))
            .filter(|lang| matches!(*lang, "en" | "zh"));
        match asked.unwrap_or(device) {
            "zh" => Self::Zh,
            _ => Self::En,
        }
    }

    pub fn pick<T>(self, en: T, zh: T) -> T {
        match self {
            Self::En => en,
            Self::Zh => zh,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_wins_over_the_device() {
        let page = "https://example.com/gen/index.html";
        for (query, device, expected) in [
            ("", "zh", Language::Zh),
            ("", "fr", Language::En),
            ("?lang=en", "zh", Language::En),
            ("?a=1&lang=zh#top", "en", Language::Zh),
            ("?lang=fr", "zh", Language::Zh),
        ] {
            assert_eq!(
                Language::of(Some(&format!("{page}{query}")), device),
                expected
            );
        }
        assert_eq!(Language::of(None, "zh"), Language::Zh);
    }
}
