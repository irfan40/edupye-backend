export interface SiteContentSeed {
  sectionKey: string;
  label: string;
  data: Record<string, any>;
}

export const SITE_CONTENT_DEFAULTS: Record<string, SiteContentSeed> = {
  global_settings: {
    sectionKey: "global_settings",
    label: "Global Settings & Footer Contact",
    data: {
      announcementText: "",
      announcementCta: "",
      supportEmail: "support@edupye.com",
      enterpriseEmail: "enterprise@edupye.com",
      primaryPhone: "",
      whatsappNumber: "",
      footerTagline:
        "Personalized 1-on-1 Online Tuition, Dual-Dock SmartBoard LMS, and Campus ERP empowering learners across Kerala, India, and the GCC.",
      socialLinks: {
        linkedin: "",
        youtube: "",
        instagram: "",
        twitter: "",
      },
    },
  },
  landing_hero: {
    sectionKey: "landing_hero",
    label: "Landing Page Hero",
    data: {
      badge: "1-on-1 Personalized Online Tuition & SmartBoard LMS",
      headlinePrefix: "Learn Smarter with",
      headlineHighlight: "Dedicated 1-on-1 Mentors",
      subtitle:
        "Interactive Dual-Dock SmartBoard classrooms, Kerala SCERT/CBSE/ICSE/IGCSE/GCC board specialists, and weekly parent progress tracking—all in one unified platform.",
      primaryCtaText: "Get Started Free",
      secondaryCtaText: "Book Free Demo",
      heroImage:
        "https://images.unsplash.com/photo-1522202176988-66273c2fd55f?auto=format&fit=crop&w=1200&q=80",
      stats: [],
    },
  },
  landing_features: {
    sectionKey: "landing_features",
    label: "Landing Personalized 1-on-1 & Steps",
    data: {
      title: "Why 1-on-1 on EduPye Beats Crowded Batches",
      subtitle:
        "Every student learns at their own pace with a dedicated mentor, real-time SmartBoard diagnostics, and transparent parent progress reports.",
      steps: [
        {
          step: "01",
          title: "Diagnostic Skill Check",
          description: "Identify current strengths, board syllabus gaps, and preferred learning pace.",
        },
        {
          step: "02",
          title: "Dedicated Mentor Match",
          description: "Pair with a screened subject specialist aligned to your child's board and timezone.",
        },
        {
          step: "03",
          title: "Live SmartBoard Classes",
          description: "Two-way interactive whiteboard, instant doubt solving, and zero classroom distractions.",
        },
        {
          step: "04",
          title: "Weekly Parent Progress",
          description: "Automated quiz analytics, 365-day HD replays, and regular parent-mentor check-ins.",
        },
      ],
    },
  },
  landing_locations: {
    sectionKey: "landing_locations",
    label: "Locations & Study Materials",
    data: {
      title: "Online Tuition Across Kerala & Abroad",
      subtitle: "Live 1-on-1 classes tailored to CBSE, ICSE, Kerala SCERT, IGCSE, IB & GCC curricula.",
      keralaCities: [],
      abroadCountries: [],
      boards: [],
    },
  },
  landing_testimonials: {
    sectionKey: "landing_testimonials",
    label: "Testimonials & Reviews",
    data: {
      title: "Loved by Parents & Students",
      subtitle: "",
      items: [],
    },
  },
  landing_faqs: {
    sectionKey: "landing_faqs",
    label: "Frequently Asked Questions",
    data: {
      title: "Questions, answered",
      subtitle: "Everything parents and students ask before starting their first trial class.",
      items: [],
    },
  },
  landing_blogs: {
    sectionKey: "landing_blogs",
    label: "News, Blogs & Highlights",
    data: {
      title: "News, Media & Academic Highlights",
      items: [],
    },
  },
  programs_catalog: {
    sectionKey: "programs_catalog",
    label: "Programs & Commerce Catalog",
    data: {
      heroTitle: "Structured Programs for Every Learning Milestone",
      heroSubtitle:
        "From early-childhood Genius Kid foundations to Exam Cracker, Techno Kid, Subject Tuition, and global Commerce qualifications.",
      // Program cards: { category: "exam-cracker" | "subject-tuition" | "genius-kid" | "techno-kid", title, subtitle, badge, duration, mode, eligibility, highlights[] }
      programs: [],
    },
  },
  showcase_lms: {
    sectionKey: "showcase_lms",
    label: "LMS Showcase Page (/lms)",
    data: {
      badge: "EduPye Smart LMS & Tuition Mode",
      title: "Interactive Learning Studio &",
      highlight: "Dual-Dock SmartBoard",
      subtitle:
        "Built directly around our Student & Teacher workspaces—uniting WebRTC live classes, Tuition Mode, Exam Cracker drills, Study Analytics, Notebooks, and 3D STEM simulations in one connected portal.",
      screenshotPath: "/images/showcase/lms-preview.jpg",
    },
  },
  showcase_institutions: {
    sectionKey: "showcase_institutions",
    label: "Institutions Showcase Page (/institutions)",
    data: {
      badge: "EduPye Campus & School ERP Suite",
      title: "Unified Campus Portal for",
      highlight: "Schools, Colleges & Academies",
      subtitle:
        "Power your entire institution from one role-based command center—managing school and college portals, departments, faculty/trainer rosters, corporate programs, and embedded live classrooms.",
      screenshotPath: "/images/showcase/institutions-preview.png",
    },
  },
  showcase_research: {
    sectionKey: "showcase_research",
    label: "Research Showcase Page (/research)",
    data: {
      badge: "EduPye Academic Research Studio",
      title: "Literature Discovery, Synthesis &",
      highlight: "Collaborative Writing",
      subtitle:
        "Purpose-built for scholars, faculty, and research teams—combining AI literature search, multi-paper synthesis, structured paper writing, citation management, and Kanban milestone tracking.",
      screenshotPath: "/images/showcase/research-preview.jpg",
    },
  },
  shop_products: {
    sectionKey: "shop_products",
    label: "EduPye Shop Products (/shop)",
    data: {
      bannerTitle: "EduPye Store — SmartBoard Gear, Study Kits & STEM Essentials",
      bannerSubtitle:
        "Tutor-tested pen tablets, board-aligned workbooks, robotics kits, and printable mind-maps shipped across India and GCC.",
      products: [],
    },
  },
  be_our_tutor: {
    sectionKey: "be_our_tutor",
    label: "Be Our Tutor (/become-a-tutor)",
    data: {
      headline: "Be Our Tutor.",
      highlight: "Teach Smart, Earn Transparently.",
      subtitle:
        "Join EduPye Academy as a verified educator with a permanent TCH-XXXXXX faculty code, guaranteed payouts, and Dual-Dock SmartBoard classrooms.",
      perks: [
        { title: "Guaranteed Payouts", description: "Transparent hourly rates with automated attendance & payout tracking." },
        { title: "Dual-Dock SmartBoard", description: "Teach with interactive whiteboards, screen share, and instant quizzes." },
        { title: "Permanent TCH Code", description: "Verified faculty identity (TCH-XXXXXX) and public educator profile." },
        { title: "Flexible Scheduling", description: "Choose your preferred slots across Indian and GCC student timezones." },
      ],
    },
  },
  legal_policies: {
    sectionKey: "legal_policies",
    label: "Legal Pages (Privacy, Terms, Cookies)",
    data: {
      privacyTitle: "Privacy Policy",
      // Bodies are blank until approved legal text is entered in the admin panel;
      // the pages then show their built-in "legal review pending" notice.
      privacyBody: "",
      termsTitle: "Terms of Service",
      termsBody: "",
      cookiesTitle: "Cookie Settings",
      cookiesBody: "",
    },
  },
};
