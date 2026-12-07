import { Navigate, Route, Routes } from 'react-router-dom';
import { Layout } from './components/Layout';
import { BuildPage } from './pages/BuildPage';
import { GlossaryPage } from './pages/GlossaryPage';
import { LegacyPage } from './pages/LegacyPage';
import { OverviewPage } from './pages/OverviewPage';
import { ReviewPage } from './pages/ReviewPage';
import { SafeWordsPage } from './pages/SafeWordsPage';
import { SettingsPage } from './pages/SettingsPage';
import { ValidationPage } from './pages/ValidationPage';
import { WritebackPage } from './pages/WritebackPage';

export function App() {
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<OverviewPage />} />
        <Route path="/runs/:runId/review" element={<ReviewPage />} />
        <Route path="/runs/:runId/validation" element={<ValidationPage />} />
        <Route path="/runs/:runId/writeback" element={<WritebackPage />} />
        <Route path="/runs/:runId/legacy" element={<LegacyPage />} />
        <Route path="/runs/:runId/build" element={<BuildPage />} />
        <Route path="/glossary" element={<GlossaryPage />} />
        <Route path="/safe-words" element={<SafeWordsPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  );
}
