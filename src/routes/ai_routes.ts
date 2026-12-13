import { Router, Request, Response, NextFunction } from "express";
import { handleAIChatController } from "../controllers/ai_controller";
import { optionalAuthenticateStudent } from "../middlewares/auth_middleware";

const router = Router();

// S-17 (owner decision): AI chat requires a signed-in user. optionalAuthenticateStudent still
// attaches the student profile when there is one; other signed-in roles keep working.
const requireSignedIn = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    res.status(401).json({ success: false, message: "Please sign in to use the AI assistant." });
    return;
  }
  next();
};

router.post("/chat", optionalAuthenticateStudent, requireSignedIn, handleAIChatController);

export default router;
